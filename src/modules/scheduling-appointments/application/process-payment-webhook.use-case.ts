import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../audit/application/audit.service';
import { CaptureOnlinePaymentUseCase } from '../../payments/application/capture-online-payment.use-case';
import { FindPaymentByGatewayReferenceUseCase, GatewayProvider, PaymentLookupResult } from '../../payments/application/find-payment-by-gateway-reference.use-case';
import { HandleLatePaymentAfterExpiryUseCase } from '../../payments/application/handle-late-payment-after-expiry.use-case';
import { MarkOnlinePaymentFailedUseCase } from '../../payments/application/mark-online-payment-failed.use-case';
import { FAWRY_GATEWAY, FawryGatewayPort } from '../../payments/application/ports/fawry-gateway.port';
import { OnlinePaymentGateways } from '../../payments/application/online-payment-gateways';
import { ParsedWebhookEvent, PaymentGatewayPort } from '../../payments/application/ports/payment-gateway.port';
import { ProcessWalletTopUpUseCase } from '../../payments/application/process-wallet-top-up.use-case';
// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
// import { computeRemainingBalance } from '../../payments/domain/payment-money.rules';
import { GetAffiliationBillingInfoUseCase } from '../../provider-directory/application/get-affiliation-billing-info.use-case';
import { ListAssistantUserIdsForBranchUseCase } from '../../provider-directory/application/list-assistant-user-ids-for-branch.use-case';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { WebhookEventRepository } from '../../../shared/core/webhooks/webhook-event.repository';
import { OptimisticLockError } from '../../../shared/kernel/prisma/optimistic-lock';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { AppointmentHoldRepository } from '../infrastructure/appointment-hold.repository';
import { copyBookedForColumns } from '../domain/booked-for';
import { AppointmentRepository } from '../infrastructure/appointment.repository';
import { AppointmentSlotRepository } from '../infrastructure/appointment-slot.repository';

export interface ProcessPaymentWebhookInput {
  provider: string;
  rawBody: Record<string, unknown>;
  hmac: string | undefined;
}

export interface ProcessPaymentWebhookResult {
  handled: boolean;
}

/**
 * File 12 Part 50 `POST /v1/webhooks/payments/{provider}` (File 11 Part
 * 05.6's documented path). Hosted in `scheduling-appointments`, not
 * `payments`, even though it's conceptually "a payments webhook" — this
 * module already depends on `payments` (for pay-at-clinic capture/refund,
 * File 12 Part 36), and this handler needs BOTH sides in one transaction
 * for the `APPOINTMENT` payable case (atomically convert the hold AND
 * capture the payment — File 11 Part 11). Hosting it in `payments` instead
 * would require `payments` to depend back on `scheduling-appointments`,
 * a circular module import; this direction has zero such issue. The
 * `WALLET_TOPUP` branch doesn't need anything from this module at all — it
 * just calls straight through to `payments`' own exported use-case — but
 * both payable types share one physical webhook URL (the gateway doesn't
 * know or care which one it's paying for), so one handler has to dispatch
 * both regardless of which module hosts it.
 *
 * File 11 Part 11's webhook idempotency invariant: the `webhook_events` row
 * is inserted FIRST, inside the same transaction as everything else — a
 * unique-constraint failure (already-seen `idempotencyKey`) short-circuits
 * before any side effect, and a mid-processing failure rolls the insert
 * back too, so a genuinely-failed delivery is correctly retryable by the
 * gateway rather than permanently swallowed.
 *
 * `provider` (the route's own `:provider` segment — `paymob` or `kashier` for
 * CARD and MOBILE_WALLET (File 12 Parts 57/58), `fawry` for FAWRY) selects which gateway's
 * `verifyWebhookSignature`/`parseWebhookEvent` runs (`resolveGateway`,
 * below), and tells `FindPaymentByGatewayReferenceUseCase` how to read the
 * reference: Paymob echoes the attempt's UUID, Fawry the numeric
 * `fawry_merchant_ref_num` (File 12 Part 55). Everything after the lookup is
 * gateway-agnostic. The payment only counts once the signature is verified
 * AND Fawry's `orderStatus` is `PAID` — the 200 from the charge call never
 * marks anything paid.
 */
@Injectable()
export class ProcessPaymentWebhookUseCase {
  private readonly logger = new Logger(ProcessPaymentWebhookUseCase.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WebhookEventRepository) private readonly webhookEvents: WebhookEventRepository,
    @Inject(OnlinePaymentGateways) private readonly onlineGateways: OnlinePaymentGateways,
    @Inject(FAWRY_GATEWAY) private readonly fawryGateway: FawryGatewayPort,
    @Inject(FindPaymentByGatewayReferenceUseCase) private readonly findPayment: FindPaymentByGatewayReferenceUseCase,
    @Inject(CaptureOnlinePaymentUseCase) private readonly captureOnlinePayment: CaptureOnlinePaymentUseCase,
    @Inject(MarkOnlinePaymentFailedUseCase) private readonly markFailed: MarkOnlinePaymentFailedUseCase,
    @Inject(HandleLatePaymentAfterExpiryUseCase) private readonly handleLatePayment: HandleLatePaymentAfterExpiryUseCase,
    @Inject(ProcessWalletTopUpUseCase) private readonly processWalletTopUp: ProcessWalletTopUpUseCase,
    @Inject(AppointmentHoldRepository) private readonly holds: AppointmentHoldRepository,
    @Inject(AppointmentSlotRepository) private readonly slots: AppointmentSlotRepository,
    @Inject(AppointmentRepository) private readonly appointments: AppointmentRepository,
    @Inject(GetAffiliationBillingInfoUseCase) private readonly affiliationBilling: GetAffiliationBillingInfoUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ListAssistantUserIdsForBranchUseCase) private readonly assistantUserIds: ListAssistantUserIdsForBranchUseCase,
  ) {}

  async execute(input: ProcessPaymentWebhookInput): Promise<ProcessPaymentWebhookResult> {
    const gateway = this.resolveGateway(input.provider);
    if (!gateway) {
      this.logger.warn({ provider: input.provider }, 'Payment webhook for an unknown provider');
      return { handled: false };
    }

    // Signature verification happens before the transaction opens — an
    // unverified webhook must never even be recorded as "seen," let alone
    // acted on (File 11 Part 06 / this task's explicit "never trust a
    // frontend/unverified success flag" requirement).
    if (!gateway.verifyWebhookSignature(input.rawBody, input.hmac)) {
      this.logger.warn({ provider: input.provider }, 'Rejected a payment webhook with an invalid/missing signature');
      return { handled: false };
    }

    const event = gateway.parseWebhookEvent(input.rawBody);
    if (event.ignored) {
      this.logger.log({ provider: input.provider, gatewayReference: event.gatewayReference }, 'Acknowledged a payment webhook that carries no payment outcome');
      return { handled: true };
    }
    return this.processVerifiedEvent(input.provider as GatewayProvider, input.rawBody, event);
  }

  /**
   * Everything after signature verification/parsing. Also the entry point for reconciliation
   * (`ReconcilePaymobPaymentsUseCase`): a gateway-inquiry result is fed through here so amount/currency
   * checks, the `webhook_events` idempotency insert (keyed by the gateway transaction id, same as the
   * webhook's) and hold/late-payment handling are identical - a late webhook for the same transaction
   * is then a no-op, and vice versa.
   */
  async processVerifiedEvent(provider: GatewayProvider, rawBody: Record<string, unknown>, event: ParsedWebhookEvent): Promise<ProcessPaymentWebhookResult> {

    return this.prisma.$transaction(async (tx) => {
      const isFirstDelivery = await this.webhookEvents.tryRecordFirstDelivery(tx, {
        provider,
        eventType: 'TRANSACTION',
        payload: rawBody as unknown as Prisma.InputJsonValue,
        idempotencyKey: event.idempotencyKey ?? event.gatewayTransactionId,
        signatureVerified: true,
      });
      if (!isFirstDelivery) {
        // Already processed by an earlier delivery of the exact same event
        // (File 11 Part 11: "a unique-constraint failure means 'already
        // processed,' not an error") — safe no-op, respond success.
        return { handled: true };
      }

      const payment = await this.findPayment.execute(tx, event.gatewayReference, provider);
      if (!payment) {
        this.logger.warn({ gatewayReference: event.gatewayReference }, 'Payment webhook referenced an unknown attempt');
        return { handled: false };
      }

      // Hardening: a SUCCESS event must collect exactly what the intent asked for, in the same currency.
      // Anything else is never credited/confirmed - logged for manual review (the delivery stays recorded so it is not retried).
      if (event.success && !this.collectedMatchesIntent(event, payment)) {
        this.logger.error(
          { paymentIntentId: payment.paymentIntentId, expectedAmount: payment.amount, expectedCurrency: payment.currency, gotAmountCents: event.amountCents, gotCurrency: event.currency },
          'Payment webhook amount/currency does not match the payment intent - NOT processed, needs manual review',
        );
        return { handled: false };
      }

      if (payment.payableType === 'WALLET_TOPUP') {
        if (event.success) {
          await this.processWalletTopUp.execute(tx, { paymentIntentId: payment.paymentIntentId });
        } else {
          await this.markFailed.execute(tx, {
            paymentAttemptId: payment.paymentAttemptId,
            paymentIntentId: payment.paymentIntentId,
            failureCode: event.failureCode ?? 'GATEWAY_DECLINED',
          });
        }
        return { handled: true };
      }

      if (payment.payableType !== 'APPOINTMENT') {
        this.logger.warn({ payableType: payment.payableType }, 'Payment webhook for an unsupported payable type');
        return { handled: false };
      }

      if (!event.success) {
        await this.markFailed.execute(tx, {
          paymentAttemptId: payment.paymentAttemptId,
          paymentIntentId: payment.paymentIntentId,
          failureCode: event.failureCode ?? 'GATEWAY_DECLINED',
        });
        return { handled: true };
      }

      const paidAttempt = { id: payment.paymentAttemptId, gatewayTransactionId: event.gatewayTransactionId };

      if (payment.intentStatus === 'CANCELLED') {
        // The hold-expiry sweep already cancelled this intent, but the money
        // was collected: it has to go back (File 12 Part 59).
        await this.handleLatePayment.execute(tx, { paymentIntentId: payment.paymentIntentId, paidAttempt });
        return { handled: true };
      }

      if (payment.intentStatus !== 'CREATED') {
        // Already captured by an earlier event for this same
        // intent — nothing further to do (covers a duplicate success
        // delivery that arrives with a different `gatewayTransactionId`,
        // e.g. a gateway-side resend under a new delivery id).
        if (payment.attemptStatus !== 'SUCCEEDED') {
          await this.reportDuplicatePayment(tx, payment, event);
        }
        return { handled: true };
      }

      const hold = await this.holds.findByPaymentIntentId(tx, payment.paymentIntentId);
      const convertible = hold && hold.status === 'ACTIVE' && hold.expires_at.getTime() > Date.now();

      if (!convertible) {
        // File 12 Part 50.6: the hold already expired (and the slot was
        // already released, possibly to a different patient) by the time
        // this success webhook arrived. Do NOT confirm the appointment —
        // capture-then-auto-refund instead.
        await this.handleLatePayment.execute(tx, {
          paymentIntentId: payment.paymentIntentId,
          paidAttempt,
        });
        return { handled: true };
      }

      try {
        await this.holds.markConverted(tx, hold.id, hold.version, new Date());
      } catch (error) {
        if (error instanceof OptimisticLockError) {
          // Lost the race to the expiry sweep between the read above and
          // this conditional update — same late-payment handling.
          await this.handleLatePayment.execute(tx, {
            paymentIntentId: payment.paymentIntentId,
            paidAttempt,
          });
          return { handled: true };
        }
        throw error;
      }

      const slot = await this.slots.findById(tx, hold.slot_id);
      if (!slot) {
        throw new Error(`AppointmentSlot ${hold.slot_id} missing for converted hold ${hold.id}`);
      }
      const slotBooked = await this.slots.markBooked(tx, slot.id);
      if (!slotBooked) {
        throw new Error(`Failed to book slot ${slot.id} for converted hold ${hold.id}`);
      }

      // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
      // const billing = await this.affiliationBilling.execute(tx, slot.doctor_clinic_affiliation_id);
      await this.captureOnlinePayment.execute(tx, {
        paymentIntentId: payment.paymentIntentId,
        paidAttempt,
      });

      const appointment = await this.appointments.create(tx, {
        id: payment.payableId,
        slotId: slot.id,
        patientId: payment.payerUserId,
        doctorClinicAffiliationId: slot.doctor_clinic_affiliation_id,
        rescheduledFromAppointmentId: hold.rescheduled_from_appointment_id ?? undefined,
        paymentIntentId: payment.paymentIntentId,
        bookedFor: copyBookedForColumns(hold),
        // From the intent stored at initiate time (validated then) — never
        // the client, never today's fee. `null` full_amount = paid in full.
        // remainingBalance: payment.fullAmount ? computeRemainingBalance(payment.fullAmount, payment.amount) : undefined, (partial payment disabled)
      });

      await this.audit.record(tx, {
        actorUserId: payment.payerUserId,
        action: 'scheduling_appointments.appointment.confirm_via_webhook',
        resourceType: 'appointment',
        resourceId: appointment.id,
      });

      await this.outbox.emit(tx, 'AppointmentConfirmed', {
        appointmentId: appointment.id,
        slotId: slot.id,
        patientId: payment.payerUserId,
        visitNumber: slot.visit_number,
      });

      // Same fan-out as `ConfirmAppointmentUseCase`: every app booking is paid
      // online, so this is where the doctor and the branch's assistants learn of it.
      const isReschedule = Boolean(hold.rescheduled_from_appointment_id);
      const { doctorUserId, clinicBranchId } = await this.affiliationBilling.execute(tx, slot.doctor_clinic_affiliation_id);
      await this.outbox.emit(tx, isReschedule ? 'AppointmentRescheduledForDoctor' : 'NewAppointmentBookedForDoctor', {
        appointmentId: appointment.id,
        doctorUserId,
      });
      for (const assistantUserId of await this.assistantUserIds.execute(tx, clinicBranchId)) {
        await this.outbox.emit(tx, isReschedule ? 'AppointmentRescheduledForAssistant' : 'NewAppointmentBookedForAssistant', {
          appointmentId: appointment.id,
          assistantUserId,
        });
      }

      return { handled: true };
    }, { timeout: 15000 });
  }

  /**
   * File 12 Part 60: a second session of the same payment was also paid (the
   * patient retried while the first was still being approved). The booking is
   * already settled by the other attempt, so this money is owed back, but no
   * automatic refund exists for it: it is recorded for a manual refund at the gateway.
   */
  private async reportDuplicatePayment(tx: Prisma.TransactionClient, payment: PaymentLookupResult, event: ParsedWebhookEvent): Promise<void> {
    this.logger.error(
      { paymentIntentId: payment.paymentIntentId, paymentAttemptId: payment.paymentAttemptId, gatewayTransactionId: event.gatewayTransactionId },
      'A second payment was collected for an already settled payment intent - refund it by hand at the gateway',
    );
    await this.audit.record(tx, {
      actorUserId: payment.payerUserId,
      action: 'payments.payment_attempt.duplicate_payment_detected',
      resourceType: 'payment_attempt',
      resourceId: payment.paymentAttemptId,
    });
  }

  private resolveGateway(provider: string): PaymentGatewayPort | FawryGatewayPort | null {
    // Both stay reachable whatever ONLINE_PAYMENT_PROVIDER says: payments started before a switch still have to settle.
    if (provider === 'paymob' || provider === 'kashier') {
      return this.onlineGateways.get(provider);
    }
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
    // if (provider === 'fawry') {
    //   return this.fawryGateway;
    // }
    return null;
  }

  /** Compares what the gateway reports it collected to the intent (money compared in minor units, currency case-insensitively). */
  private collectedMatchesIntent(
    event: { amountCents?: number; currency?: string },
    payment: { amount: string; currency: string },
  ): boolean {
    if (event.amountCents === undefined || event.currency === undefined) {
      return false;
    }
    return event.amountCents === Math.round(Number(payment.amount) * 100) && event.currency.toUpperCase() === payment.currency.toUpperCase();
  }
}
