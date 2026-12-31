import { Inject, Injectable } from '@nestjs/common';
import { GetOnlinePaymentStateUseCase, OnlinePaymentState } from '../../payments/application/get-online-payment-state.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { AppointmentHoldRepository } from '../infrastructure/appointment-hold.repository';
import { ReconcilePaymobPaymentsUseCase } from './reconcile-paymob-payments.use-case';

export type HoldPaymentStatus =
  /** No outcome yet. */
  | 'PENDING'
  /** The last attempt was declined and the hold is still valid: the patient may pay again. */
  | 'FAILED'
  | 'CONFIRMED'
  /** The hold ended with no payment recorded. Money found later is refunded, never booked. */
  | 'EXPIRED'
  /** Paid after the hold ended: no booking, the fee is on its way back. */
  | 'REFUND_PENDING'
  | 'REFUNDED';

export interface HoldPaymentStatusResult {
  status: HoldPaymentStatus;
  paymentIntentId: string;
  appointmentId: string;
  /** Until when the slot stays reserved. */
  expiresAt: string;
}

/**
 * File 12 Part 60 `GET|POST /v1/appointments/{holdId}/payments[/check]`: what
 * the patient's payment screen shows. Before this the app could only poll the
 * appointment, where "declined", "still processing" and "refunded" are all the
 * same 404.
 */
@Injectable()
export class GetHoldPaymentStatusUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AppointmentHoldRepository) private readonly holds: AppointmentHoldRepository,
    @Inject(GetOnlinePaymentStateUseCase) private readonly paymentState: GetOnlinePaymentStateUseCase,
    @Inject(ReconcilePaymobPaymentsUseCase) private readonly reconcile: ReconcilePaymobPaymentsUseCase,
  ) {}

  async execute(holdId: string, actor: AccessTokenPayload): Promise<HoldPaymentStatusResult> {
    const { hold, payment } = await this.load(holdId, actor);
    return {
      status: resolveStatus(hold, payment, new Date()),
      paymentIntentId: payment.paymentIntentId,
      appointmentId: payment.payableId,
      expiresAt: hold.expires_at.toISOString(),
    };
  }

  /**
   * Asks the gateway about the unresolved attempts first, so a lost webhook
   * still confirms the booking while its hold is valid. The answer goes through
   * the webhook's own path; a gateway error leaves the status as it was.
   */
  async check(holdId: string, actor: AccessTokenPayload): Promise<HoldPaymentStatusResult> {
    const { payment } = await this.load(holdId, actor);
    if (payment.unresolvedAttempts.length > 0) {
      await this.reconcile.reconcileAttempts(payment.paymentIntentId, payment.unresolvedAttempts);
    }
    return this.execute(holdId, actor);
  }

  private async load(holdId: string, actor: AccessTokenPayload) {
    const hold = await this.holds.findById(this.prisma, holdId);
    if (!hold || hold.patient_id !== actor.sub) {
      throw new NotFoundError('AppointmentHold', holdId);
    }
    const payment = hold.payment_intent_id ? await this.paymentState.execute(this.prisma, hold.payment_intent_id) : null;
    if (!payment) {
      throw new NotFoundError('PaymentIntent', holdId);
    }
    return { hold, payment };
  }
}

function resolveStatus(hold: { status: string; expires_at: Date }, payment: OnlinePaymentState, now: Date): HoldPaymentStatus {
  if (hold.status === 'CONVERTED') {
    return 'CONFIRMED';
  }
  switch (payment.intentStatus) {
    case 'REFUNDED':
    case 'PARTIALLY_REFUNDED':
      return 'REFUNDED';
    case 'CAPTURED':
    case 'SETTLED':
      return 'REFUND_PENDING';
    default:
      break;
  }
  if (payment.intentStatus !== 'CREATED' || hold.status !== 'ACTIVE' || hold.expires_at.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return payment.latestAttemptStatus === 'FAILED' ? 'FAILED' : 'PENDING';
}
