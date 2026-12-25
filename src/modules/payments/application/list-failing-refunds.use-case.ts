import { Inject, Injectable } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import { REFUND_CONSTANTS } from '../../../shared/config/constants';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { FailingRefundRow, RefundRepository } from '../infrastructure/refund.repository';
import { OnlineGatewayProvider, OnlinePaymentGateways } from './online-payment-gateways';
import { extractFawryReferenceCode } from './ports/fawry-gateway.port';

export interface FailingRefund {
  id: string;
  paymentIntentId: string;
  /** Fixed 2-decimal string. */
  amount: string;
  currency: string;
  method: PaymentMethod;
  /** Whose dashboard a manual refund has to be made on (File 12 Part 58). */
  gateway: OnlineGatewayProvider | 'fawry';
  reason: string | null;
  attempts: number;
  /** Enough tries failed that someone should refund it on the gateway's dashboard. */
  needsManualRefund: boolean;
  lastError: string | null;
  nextAttemptAt: string | null;
  requestedAt: string;
  /** The gateway's id of the paid transaction; `null` for payments captured before it was recorded. */
  gatewayTransactionId: string | null;
  /** The Fawry number, or the reference our payment carries at Paymob or Kashier. */
  gatewayReference: string | null;
  patient: { id: string; name: string; phone: string };
}

export interface ListFailingRefundsResult {
  items: FailingRefund[];
  /** All failing refunds, also when `items` is cut at the limit. */
  totalCount: number;
}

/**
 * `GET /v1/finance/refunds` (ADMIN): service-fee refunds the gateway keeps
 * refusing. Read-only: the worker keeps retrying, and it completes a
 * Paymob or Kashier row by itself after a manual refund on that gateway's
 * dashboard. The Fawry adapter
 * has no such check, so add one there before Fawry payments are switched on.
 */
@Injectable()
export class ListFailingRefundsUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RefundRepository) private readonly refunds: RefundRepository,
    @Inject(OnlinePaymentGateways) private readonly gateways: OnlinePaymentGateways,
  ) {}

  async execute(limit: number, now: Date = new Date()): Promise<ListFailingRefundsResult> {
    const staleBefore = new Date(now.getTime() - REFUND_CONSTANTS.STALE_PROCESSING_MINUTES * 60_000);
    const [rows, totalCount] = await Promise.all([
      this.refunds.listFailing(this.prisma, { staleBefore, limit }),
      this.refunds.countFailing(this.prisma, staleBefore),
    ]);
    return { items: rows.map((row) => toFailingRefund(row, this.gateways)), totalCount };
  }
}

function toFailingRefund(row: FailingRefundRow, gateways: OnlinePaymentGateways): FailingRefund {
  const intent = row.payment_intent;
  const attempts = intent.payment_attempts;
  const paid = attempts.find((attempt) => attempt.gateway_transaction_id !== null);
  const latest = paid ?? attempts.at(0);
  const fawryCode = attempts.map((attempt) => extractFawryReferenceCode(attempt.metadata)).find((code) => code !== null);

  return {
    id: row.id,
    paymentIntentId: intent.id,
    amount: row.amount.toFixed(2),
    currency: intent.currency,
    method: intent.method,
    gateway: intent.method === 'FAWRY' ? 'fawry' : gateways.forAttempt(latest?.metadata),
    reason: row.reason,
    attempts: row.attempts,
    needsManualRefund: row.attempts >= REFUND_CONSTANTS.ALERT_AFTER_ATTEMPTS,
    lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    requestedAt: row.created_at.toISOString(),
    gatewayTransactionId: paid?.gateway_transaction_id ?? null,
    gatewayReference: intent.method === 'FAWRY' ? (fawryCode ?? null) : (latest?.gateway_reference ?? latest?.id ?? null),
    patient: {
      id: intent.payer.id,
      name: [intent.payer.first_name, intent.payer.last_name].filter(Boolean).join(' '),
      phone: intent.payer.phone,
    },
  };
}
