import { Inject, Injectable } from '@nestjs/common';
import { PaymentMethod, Prisma } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { PaymentIntentRepository } from '../infrastructure/payment-intent.repository';
import { RefundRepository } from '../infrastructure/refund.repository';
import { ProcessCancellationRefundUseCase } from './process-cancellation-refund.use-case';

export type ServiceFeeRefundReason = 'HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED' | 'DOCTOR_CANCELLED';

export interface RequestServiceFeeRefundInput {
  paymentIntentId: string;
  reason: ServiceFeeRefundReason;
}

export interface RequestServiceFeeRefundResult {
  /** Decimal string; `0.00` when there was nothing paid in the app to give back. */
  refundAmount: string;
}

const NOTHING_TO_REFUND: RequestServiceFeeRefundResult = { refundAmount: '0.00' };

/** Methods whose money sits at a payment gateway and goes back through it. */
export const GATEWAY_REFUND_METHODS: readonly PaymentMethod[] = ['CARD', 'MOBILE_WALLET', 'FAWRY'];

/**
 * File 12 Part 59: the one place that decides a service fee goes back to the
 * patient. The callers own the policy (a payment whose booking was never
 * confirmed, or a doctor's cancellation; a patient's own cancellation is not
 * refunded). The amount is always the whole fee.
 *
 * Runs inside the caller's transaction and never calls a gateway: it records a
 * `REQUESTED` refund that `ProcessPendingRefundsUseCase` (worker) sends back
 * to the card / e-wallet that paid. The intent stays `CAPTURED` until the
 * gateway accepts. An old booking paid from the in-app balance is the
 * exception: that money never reached a card, so it returns to the balance at
 * once.
 */
@Injectable()
export class RequestServiceFeeRefundUseCase {
  constructor(
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
    @Inject(RefundRepository) private readonly refunds: RefundRepository,
    @Inject(ProcessCancellationRefundUseCase) private readonly balanceRefund: ProcessCancellationRefundUseCase,
  ) {}

  async execute(tx: Prisma.TransactionClient, input: RequestServiceFeeRefundInput): Promise<RequestServiceFeeRefundResult> {
    const intent = await this.paymentIntents.findById(tx, input.paymentIntentId);
    if (!intent) {
      throw new NotFoundError('PaymentIntent', input.paymentIntentId);
    }
    if (intent.status !== 'CAPTURED') {
      return NOTHING_TO_REFUND;
    }
    if (intent.method === 'INTERNAL_WALLET') {
      const { refundAmount } = await this.balanceRefund.execute(tx, { paymentIntentId: intent.id, feePercent: 0 });
      return { refundAmount };
    }
    if (!GATEWAY_REFUND_METHODS.includes(intent.method)) {
      return NOTHING_TO_REFUND;
    }

    // Bumping the version serialises two requests for the same intent: the
    // loser rolls back instead of recording a second refund.
    const locked = await this.paymentIntents.lockForRefund(tx, intent.id, intent.version);
    if (!locked) {
      throw new ConflictError('PAYMENT_INTENT_STATE_CHANGED', 'تم تعديل عملية الدفع من جهة أخرى. حدّث الصفحة ثم أعد المحاولة.', {
        paymentIntentId: intent.id,
      });
    }

    const amount = intent.amount.toFixed(2);
    const existing = await this.refunds.findOpenByPaymentIntentId(tx, intent.id);
    if (!existing) {
      await this.refunds.create(tx, { paymentIntentId: intent.id, amount, reason: input.reason, status: 'REQUESTED' });
    }
    return { refundAmount: amount };
  }
}
