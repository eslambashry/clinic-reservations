import { Inject, Injectable } from '@nestjs/common';
import { PaymentAttemptStatus, PaymentIntentStatus, Prisma } from '@prisma/client';
import { PaymentAttemptRepository } from '../infrastructure/payment-attempt.repository';
import { PaymentIntentRepository } from '../infrastructure/payment-intent.repository';
import { UnresolvedOnlineAttempt } from './find-stale-pending-online-payments.use-case';
import { OnlinePaymentGateways } from './online-payment-gateways';

export interface OnlinePaymentState {
  paymentIntentId: string;
  /** The id the appointment is (or will be) created under. */
  payableId: string;
  intentStatus: PaymentIntentStatus;
  /** `null` when no attempt was ever recorded. */
  latestAttemptStatus: PaymentAttemptStatus | null;
  /** Attempts the gateway has not given an outcome for yet. */
  unresolvedAttempts: UnresolvedOnlineAttempt[];
}

/** File 12 Part 60: read-only state of one online payment, for `scheduling-appointments` to show the patient or check at the gateway. */
@Injectable()
export class GetOnlinePaymentStateUseCase {
  constructor(
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
    @Inject(PaymentAttemptRepository) private readonly paymentAttempts: PaymentAttemptRepository,
    @Inject(OnlinePaymentGateways) private readonly gateways: OnlinePaymentGateways,
  ) {}

  async execute(db: Prisma.TransactionClient, paymentIntentId: string): Promise<OnlinePaymentState | null> {
    const intent = await this.paymentIntents.findById(db, paymentIntentId);
    if (!intent) {
      return null;
    }
    const attempts = await this.paymentAttempts.listByPaymentIntentId(db, intent.id);
    return {
      paymentIntentId: intent.id,
      payableId: intent.payable_id,
      intentStatus: intent.status,
      latestAttemptStatus: attempts[0]?.status ?? null,
      // Fawry has its own port and never goes through the hosted-page gateways.
      unresolvedAttempts:
        intent.method === 'FAWRY'
          ? []
          : attempts
              .filter((attempt) => attempt.status === 'INITIATED')
              .map((attempt) => ({ id: attempt.id, gatewayReference: attempt.gateway_reference, gateway: this.gateways.forAttempt(attempt.metadata) })),
    };
  }
}
