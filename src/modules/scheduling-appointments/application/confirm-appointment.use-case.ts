import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../../audit/application/audit.service';
import { CaptureInternalWalletPaymentUseCase } from '../../payments/application/capture-internal-wallet-payment.use-case';
// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
// import { CapturePayAtClinicPaymentUseCase } from '../../payments/application/capture-pay-at-clinic-payment.use-case';
import { GetAffiliationBillingInfoUseCase } from '../../provider-directory/application/get-affiliation-billing-info.use-case';
import { ListAssistantUserIdsForBranchUseCase } from '../../provider-directory/application/list-assistant-user-ids-for-branch.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { BusinessRuleError, DomainError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { OptimisticLockError } from '../../../shared/kernel/prisma/optimistic-lock';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { copyBookedForColumns } from '../domain/booked-for';
import { AppointmentRepository } from '../infrastructure/appointment.repository';
import { AppointmentHoldRepository } from '../infrastructure/appointment-hold.repository';
import { AppointmentSlotRepository } from '../infrastructure/appointment-slot.repository';
// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
// import { ResolveAppointmentPaymentAmountUseCase } from './resolve-appointment-payment-amount.use-case';
import { ServiceFeeReader } from '../../../shared/kernel/policy-config/service-fee.reader';

export interface ConfirmAppointmentInput {
  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // paymentMethod: 'PAY_AT_CLINIC' | 'INTERNAL_WALLET' | 'ONLINE';
  paymentMethod: 'INTERNAL_WALLET' | 'ONLINE';
  paymentIntentId?: string;
  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // paymentAmount?: string; (partial payment disabled)
}

export interface ConfirmAppointmentResult {
  appointmentId: string;
  status: 'CONFIRMED';
}

function holdExpired(holdId: string): DomainError {
  return new DomainError(410, 'HOLD_EXPIRED', 'انتهت مهلة الحجز المؤقت أو تم استخدامه. ابدأ حجزًا جديدًا.', { holdId });
}

/**
 * File 10 §2.3 `POST /v1/appointments/{holdId}/confirm` / File 12 Part 35.
 * One transaction: re-check the hold is still `ACTIVE` and unexpired while
 * converting it (Part 35.5), flip the slot `HELD→BOOKED`, capture a
 * pay-at-clinic payment (Part 36) for the affiliation's consult fee, then
 * create the `Appointment` (Part 35.1 — this is where the row is born, not
 * at hold time) straight to `CONFIRMED` with `payment_intent_id` populated.
 */
@Injectable()
export class ConfirmAppointmentUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AppointmentHoldRepository) private readonly holds: AppointmentHoldRepository,
    @Inject(AppointmentSlotRepository) private readonly slots: AppointmentSlotRepository,
    @Inject(AppointmentRepository) private readonly appointments: AppointmentRepository,
    @Inject(GetAffiliationBillingInfoUseCase) private readonly affiliationBilling: GetAffiliationBillingInfoUseCase,
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
    // @Inject(CapturePayAtClinicPaymentUseCase) private readonly paymentsCapture: CapturePayAtClinicPaymentUseCase,
    @Inject(CaptureInternalWalletPaymentUseCase) private readonly walletCapture: CaptureInternalWalletPaymentUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ListAssistantUserIdsForBranchUseCase) private readonly assistantUserIds: ListAssistantUserIdsForBranchUseCase,
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
    // @Inject(ResolveAppointmentPaymentAmountUseCase) private readonly resolvePaymentAmount: ResolveAppointmentPaymentAmountUseCase,
    @Inject(ServiceFeeReader) private readonly serviceFeeReader: ServiceFeeReader,
  ) {}

  async execute(holdId: string, input: ConfirmAppointmentInput, actor: AccessTokenPayload): Promise<ConfirmAppointmentResult> {
    if ((input.paymentMethod as string) === 'PAY_AT_CLINIC') {
      throw new DomainError(422, 'PAYMENT_METHOD_NOT_SUPPORTED', 'الدفع في العيادة غير متاح. ادفع رسوم الخدمة بالبطاقة أو بالمحفظة الإلكترونية.');
    }
    if (input.paymentMethod === 'ONLINE') {
      // File 12 Part 50.1: CARD is asynchronous and
      // never go through this endpoint — use
      // `POST /v1/appointments/{holdId}/payments` instead, which confirms
      // only once a gateway webhook reports success.
      throw new DomainError(
        422,
        'PAYMENT_METHOD_NOT_SUPPORTED',
        'استخدم /appointments/{holdId}/payments لدفع رسوم الخدمة بالبطاقة.',
      );
    }

    // Explicit timeout (Prisma's default is 5000ms): this transaction now
    // does ~13 sequential round trips (hold/slot checks, payment capture's
    // intent/rate/splits/ledger writes, appointment create, audit, outbox)
    // that must stay atomic together (File 11 Part 11) — under this
    // environment's real network latency to Postgres, the default window
    // was intermittently too tight and caused flaky P2028 timeouts.
    return this.prisma.$transaction(async (tx) => {
      const hold = await this.holds.findById(tx, holdId);
      if (!hold || hold.patient_id !== actor.sub) {
        throw new NotFoundError('AppointmentHold', holdId);
      }

      try {
        await this.holds.markConverted(tx, hold.id, hold.version, new Date());
      } catch (error) {
        if (error instanceof OptimisticLockError) {
          throw holdExpired(holdId);
        }
        throw error;
      }

      const slot = await this.slots.findById(tx, hold.slot_id);
      if (!slot) {
        throw new NotFoundError('AppointmentSlot', hold.slot_id);
      }

      const slotBooked = await this.slots.markBooked(tx, slot.id);
      if (!slotBooked) {
        // Defense-in-depth: markConverted above already re-checked the hold, so this shouldn't happen absent a slot/hold desync.
        throw holdExpired(holdId);
      }

      // Pre-generated so the same UUID can be used as PaymentIntent.payable_id
      // before the Appointment row exists — breaks the circular reference
      // between the two rows (File 12 Part 36.4).
      const appointmentId = randomUUID();

      const billing = await this.affiliationBilling.execute(tx, slot.doctor_clinic_affiliation_id);

      // Fee-only flow: the service fee snapshotted on the hold is the ONLY amount charged (consult fee is informational).
      // Legacy holds created before the snapshot existed fall back to the current policy.
      const serviceFee = hold.service_fee ? Number(hold.service_fee).toFixed(2) : (await this.serviceFeeReader.get(tx)).amount;

      // idempotencyKey: hold:${hold.id} - markConverted's optimistic lock guarantees this runs at most once per hold.
      const capture = await this.walletCapture.execute(tx, {
        payerUserId: actor.sub,
        payableType: 'APPOINTMENT',
        payableId: appointmentId,
        amount: serviceFee,
        currency: billing.currency,
        idempotencyKey: `hold:${hold.id}`,
      });

      // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
      // // Partial payment applies to INTERNAL_WALLET only; PAY_AT_CLINIC is a
      // // single in-person collection of the whole fee and stays unchanged (a
      // // client sending an amount there is rejected, never silently ignored).
      // if (input.paymentMethod === 'PAY_AT_CLINIC' && input.paymentAmount !== undefined) {
      // throw new BusinessRuleError('PAYMENT_AMOUNT_NOT_SUPPORTED', 'الدفع الجزئي غير متاح مع الدفع في العيادة.');
      // }
      // const resolved =
      // input.paymentMethod === 'INTERNAL_WALLET'
      // ? await this.resolvePaymentAmount.execute(tx, { requestedAmount: input.paymentAmount, consultFee: billing.consultFee })
      // : null;
      // 
      // // idempotencyKey: hold:${hold.id}, not the (still-unwired) client
      // // Idempotency-Key header — safe/unique because holds.markConverted's
      // // optimistic lock above already guarantees this code path runs at
      // // most once per hold; a retried client call fails earlier, at
      // // HOLD_EXPIRED (File 12 Part 36.5). File 12 Part 50.4: the same
      // // guarantee is why `CaptureInternalWalletPaymentUseCase` needs no
      // // separate double-debit protection of its own.
      // const capture =
      // resolved
      // ? await this.walletCapture.execute(tx, {
      // payerUserId: actor.sub,
      // payableType: 'APPOINTMENT',
      // payableId: appointmentId,
      // amount: resolved.paymentAmount,
      // fullAmount: resolved.fullAmount,
      // currency: billing.currency,
      // providerType: 'DOCTOR',
      // providerId: billing.doctorId,
      // idempotencyKey: `hold:${hold.id}`,
      // })
      // : await this.paymentsCapture.execute(tx, {
      // payerUserId: actor.sub,
      // payableType: 'APPOINTMENT',
      // payableId: appointmentId,
      // amount: billing.consultFee,
      // currency: billing.currency,
      // providerType: 'DOCTOR',
      // providerId: billing.doctorId,
      // idempotencyKey: `hold:${hold.id}`,
      // });

      const appointment = await this.appointments.create(tx, {
        id: appointmentId,
        slotId: slot.id,
        patientId: actor.sub,
        doctorClinicAffiliationId: slot.doctor_clinic_affiliation_id,
        rescheduledFromAppointmentId: hold.rescheduled_from_appointment_id ?? undefined,
        paymentIntentId: capture.paymentIntentId,
        bookedFor: copyBookedForColumns(hold),
        // remainingBalance: resolved?.remainingBalance, (partial payment disabled)
      });

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'scheduling_appointments.appointment.confirm',
        resourceType: 'appointment',
        resourceId: appointment.id,
      });

      await this.outbox.emit(tx, 'AppointmentConfirmed', {
        appointmentId: appointment.id,
        slotId: slot.id,
        patientId: actor.sub,
        visitNumber: slot.visit_number,
      });

      // Separate event from the patient-facing one above — the two
      // templates have different recipients (patient vs doctor) and the
      // outbox is strictly one event -> one template (File 12 Part 53).
      const isReschedule = Boolean(hold.rescheduled_from_appointment_id);
      await this.outbox.emit(tx, isReschedule ? 'AppointmentRescheduledForDoctor' : 'NewAppointmentBookedForDoctor', {
        appointmentId: appointment.id,
        doctorUserId: billing.doctorUserId,
      });

      // One event per assistant at this branch — same reasoning as the
      // doctor event above, just fanned out to however many assistants are
      // assigned to this specific branch (not every branch the doctor has).
      const assistantIds = await this.assistantUserIds.execute(tx, billing.clinicBranchId);
      for (const assistantUserId of assistantIds) {
        await this.outbox.emit(tx, isReschedule ? 'AppointmentRescheduledForAssistant' : 'NewAppointmentBookedForAssistant', {
          appointmentId: appointment.id,
          assistantUserId,
        });
      }

      return { appointmentId: appointment.id, status: 'CONFIRMED' as const };
    }, { timeout: 15000 });
  }
}
