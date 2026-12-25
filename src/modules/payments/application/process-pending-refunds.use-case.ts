import { Inject, Injectable, Logger } from '@nestjs/common';
import { PaymentAttempt, PaymentIntent, Refund } from '@prisma/client';
import { REFUND_CONSTANTS } from '../../../shared/config/constants';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { PaymentAttemptRepository } from '../infrastructure/payment-attempt.repository';
import { PaymentIntentRepository } from '../infrastructure/payment-intent.repository';
import { RefundRepository } from '../infrastructure/refund.repository';
import { OnlinePaymentGateways } from './online-payment-gateways';
import { FAWRY_GATEWAY, FawryGatewayPort, extractFawryReferenceCode } from './ports/fawry-gateway.port';
import { PaymentGatewayPort } from './ports/payment-gateway.port';

export interface ProcessPendingRefundsResult {
  completed: number;
  retrying: number;
}

/**
 * File 12 Part 59: sends each `REQUESTED` refund to the gateway that took the
 * payment, outside any DB transaction.
 *
 * - A row is claimed (`PROCESSING`, version-guarded) before the call, so two
 *   workers never send the same one.
 * - A crash after the claim, or a failed save after the gateway accepted,
 *   leaves the row `PROCESSING`; it is picked up again after
 *   `STALE_PROCESSING_MINUTES`. That is safe because
 *   `PaymentGatewayPort.refund` first checks whether the money already went
 *   back.
 * - A failure is retried with a growing delay, never abandoned: the patient is
 *   still owed the money. After `ALERT_AFTER_ATTEMPTS` it is logged as an
 *   error for Ops. Refunding it by hand on the gateway's dashboard is enough:
 *   the next run sees it and completes the row.
 */
@Injectable()
export class ProcessPendingRefundsUseCase {
  private readonly logger = new Logger(ProcessPendingRefundsUseCase.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RefundRepository) private readonly refunds: RefundRepository,
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
    @Inject(PaymentAttemptRepository) private readonly paymentAttempts: PaymentAttemptRepository,
    @Inject(OnlinePaymentGateways) private readonly gateways: OnlinePaymentGateways,
    @Inject(FAWRY_GATEWAY) private readonly fawryGateway: FawryGatewayPort,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async execute(now: Date = new Date()): Promise<ProcessPendingRefundsResult> {
    const due = await this.refunds.findDue(this.prisma, {
      now,
      staleBefore: new Date(now.getTime() - REFUND_CONSTANTS.STALE_PROCESSING_MINUTES * 60_000),
      limit: REFUND_CONSTANTS.BATCH_SIZE,
    });

    const result: ProcessPendingRefundsResult = { completed: 0, retrying: 0 };
    for (const refund of due) {
      if (!(await this.refunds.claim(this.prisma, refund.id, refund.version))) {
        continue;
      }
      const claimed = { ...refund, version: refund.version + 1, attempts: refund.attempts + 1 };
      try {
        const gatewayRefundReference = await this.sendToGateway(claimed);
        await this.complete(claimed, gatewayRefundReference, now);
        result.completed += 1;
      } catch (error) {
        await this.scheduleRetry(claimed, error, now);
        result.retrying += 1;
      }
    }
    return result;
  }

  private async sendToGateway(refund: Refund): Promise<string | undefined> {
    const intent = await this.paymentIntents.findById(this.prisma, refund.payment_intent_id);
    if (!intent) {
      throw new Error('Payment intent not found');
    }
    const amount = refund.amount.toFixed(2);
    const attempts = await this.paymentAttempts.listByPaymentIntentId(this.prisma, intent.id);

    if (intent.method === 'FAWRY') {
      const referenceCode = attempts.map((attempt) => extractFawryReferenceCode(attempt.metadata)).find((code) => code !== null);
      if (!referenceCode) {
        throw new Error('No Fawry reference number recorded for this payment');
      }
      return (await this.fawryGateway.refund(referenceCode, amount, refund.reason ?? undefined)).gatewayRefundReference;
    }

    const paid = await this.findPaidAttempt(intent, attempts);
    const result = await this.gatewayFor(paid).refund(paid.gateway_reference ?? paid.id, amount, paid.gateway_transaction_id ?? undefined);
    return result.gatewayRefundReference;
  }

  /** The gateway that took this attempt's money, which may not be the one taking new payments (File 12 Part 58). */
  private gatewayFor(attempt: PaymentAttempt): PaymentGatewayPort {
    return this.gateways.get(this.gateways.forAttempt(attempt.metadata));
  }

  /** The attempt that collected the money. Payments captured before `gateway_transaction_id` existed are looked up at the gateway. */
  private async findPaidAttempt(intent: PaymentIntent, attempts: PaymentAttempt[]): Promise<PaymentAttempt> {
    const recorded = attempts.find((attempt) => attempt.gateway_transaction_id !== null);
    if (recorded) {
      return recorded;
    }
    for (const attempt of attempts) {
      const inquiry = await this.gatewayFor(attempt).queryTransaction(attempt.gateway_reference ?? attempt.id);
      if (inquiry.status === 'PAID') {
        return attempt;
      }
    }
    throw new Error(`The gateway reports no paid attempt for payment intent ${intent.id}`);
  }

  private async complete(refund: Refund, gatewayRefundReference: string | undefined, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const completed = await this.refunds.markCompleted(tx, refund.id, refund.version, { gatewayRefundReference, completedAt: now });
      if (!completed) {
        return;
      }
      const intent = await this.paymentIntents.findById(tx, refund.payment_intent_id);
      if (!intent) {
        return;
      }
      await this.paymentIntents.markRefunded(tx, intent.id, intent.version, 'REFUNDED');
      await this.outbox.emit(tx, 'RefundIssued', {
        paymentIntentId: intent.id,
        payerUserId: intent.payer_user_id,
        refundAmount: refund.amount.toFixed(2),
        currency: intent.currency,
        destination: 'ORIGINAL_METHOD',
      });
    });
  }

  private async scheduleRetry(refund: Refund, error: unknown, now: Date): Promise<void> {
    const delayMinutes = Math.min(
      REFUND_CONSTANTS.RETRY_BASE_MINUTES * 2 ** (refund.attempts - 1),
      REFUND_CONSTANTS.RETRY_MAX_MINUTES,
    );
    await this.refunds.releaseForRetry(this.prisma, refund.id, refund.version, {
      nextAttemptAt: new Date(now.getTime() + delayMinutes * 60_000),
      lastError: describeError(error),
    });

    const context = { err: error, refundId: refund.id, paymentIntentId: refund.payment_intent_id, attempts: refund.attempts };
    if (refund.attempts >= REFUND_CONSTANTS.ALERT_AFTER_ATTEMPTS) {
      this.logger.error(context, 'A patient refund keeps failing at the gateway - needs manual Ops follow-up');
    } else {
      this.logger.warn(context, 'Gateway refund failed; will retry');
    }
  }
}

/** `ExternalProviderError` carries a generic patient-facing sentence; the useful text is on its `cause`. */
function describeError(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return (cause instanceof Error ? cause.message : String(cause)).slice(0, 300);
}
