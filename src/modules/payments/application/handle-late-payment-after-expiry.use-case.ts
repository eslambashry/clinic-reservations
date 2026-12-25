import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConflictError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PaymentAttemptRepository } from '../infrastructure/payment-attempt.repository';
import { PaymentIntentRepository } from '../infrastructure/payment-intent.repository';
import { RequestServiceFeeRefundUseCase } from './request-service-fee-refund.use-case';

export interface HandleLatePaymentAfterExpiryInput {
  paymentIntentId: string;
  /** The attempt that collected the money, and the gateway's own transaction id for it (what the refund targets). */
  paidAttempt: { id: string; gatewayTransactionId: string };
}

/**
 * File 12 Part 50.6 — a payment success that arrives after its hold expired.
 * By the time this runs, the caller (the webhook use-case) has already
 * determined the hold is no longer convertible, so the slot may belong to a
 * different patient and the appointment must not be confirmed. The only
 * correct move is to record that the money was really captured, then give it
 * back. This never touches the appointment/hold/slot — those are already final.
 *
 * File 12 Part 59: the money goes back to the card / e-wallet that paid, not
 * to an in-app balance. This only requests the refund; the worker sends it to
 * the gateway (`ProcessPendingRefundsUseCase`), so no network call runs inside
 * the webhook's transaction.
 */
@Injectable()
export class HandleLatePaymentAfterExpiryUseCase {
  constructor(
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
    @Inject(PaymentAttemptRepository) private readonly paymentAttempts: PaymentAttemptRepository,
    @Inject(RequestServiceFeeRefundUseCase) private readonly requestRefund: RequestServiceFeeRefundUseCase,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async execute(tx: Prisma.TransactionClient, input: HandleLatePaymentAfterExpiryInput): Promise<void> {
    const intent = await this.paymentIntents.findById(tx, input.paymentIntentId);
    // CANCELLED is the normal case: the hold-expiry sweep cancels the intent
    // within a minute. Anything else was already handled by an earlier delivery.
    if (!intent || (intent.status !== 'CREATED' && intent.status !== 'CANCELLED')) {
      return;
    }

    const captured = await this.paymentIntents.markCapturedLate(tx, intent.id, intent.version);
    if (!captured) {
      // The sweep (or another delivery) moved the intent after the read above.
      // Returning would commit the delivery as processed and keep the money, so
      // roll back: the gateway's redelivery or reconciliation runs it again.
      throw new ConflictError('PAYMENT_INTENT_STATE_CHANGED', 'تم تعديل عملية الدفع من جهة أخرى. حدّث الصفحة ثم أعد المحاولة.', {
        paymentIntentId: intent.id,
      });
    }
    await this.paymentAttempts.markSucceeded(tx, input.paidAttempt.id, input.paidAttempt.gatewayTransactionId);

    const reason = 'HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED';
    await this.requestRefund.execute(tx, { paymentIntentId: intent.id, reason });

    await this.outbox.emit(tx, 'PaymentAutoRefunded', {
      paymentIntentId: intent.id,
      payerUserId: intent.payer_user_id,
      amount: intent.amount.toFixed(2),
      currency: intent.currency,
      reason,
    });
  }
}
