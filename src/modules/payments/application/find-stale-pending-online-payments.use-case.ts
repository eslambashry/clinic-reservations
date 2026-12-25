import { Inject, Injectable } from '@nestjs/common';
import { PayableType, PaymentIntentStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { PaymentIntentRepository } from '../infrastructure/payment-intent.repository';
import { OnlineGatewayProvider, OnlinePaymentGateways } from './online-payment-gateways';

/** An attempt with no outcome yet, and the gateway it was sent to. */
export interface UnresolvedOnlineAttempt {
  /** Also the merchant reference sent to the gateway. */
  id: string;
  gatewayReference: string | null;
  gateway: OnlineGatewayProvider;
}

export interface StalePendingOnlinePayment {
  paymentIntentId: string;
  payableType: PayableType;
  createdAt: Date;
  /** Every one of them, not only the latest: after a retry the money may have been taken by an earlier attempt. */
  unresolvedAttempts: UnresolvedOnlineAttempt[];
}

export interface FindStalePendingOnlinePaymentsInput {
  payableTypes: PayableType[];
  /** Defaults to `CREATED`. */
  statuses?: PaymentIntentStatus[];
  olderThan: Date;
  newerThan?: Date;
  requireInitiatedAttempt: boolean;
  limit: number;
}

/** Exposes online Paymob/Kashier (CARD/MOBILE_WALLET) intents that may still have an unknown outcome to the reconciliation/cleanup jobs without leaking the repository. */
@Injectable()
export class FindStalePendingOnlinePaymentsUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
    @Inject(OnlinePaymentGateways) private readonly gateways: OnlinePaymentGateways,
  ) {}

  async execute(input: FindStalePendingOnlinePaymentsInput): Promise<StalePendingOnlinePayment[]> {
    const rows = await this.paymentIntents.findStalePendingOnline(this.prisma, { ...input, statuses: input.statuses ?? ['CREATED'] });
    return rows.map((row) => ({
      paymentIntentId: row.id,
      payableType: row.payable_type,
      createdAt: row.created_at,
      unresolvedAttempts: row.payment_attempts.map((attempt) => ({
        id: attempt.id,
        gatewayReference: attempt.gateway_reference,
        gateway: this.gateways.forAttempt(attempt.metadata),
      })),
    }));
  }
}
