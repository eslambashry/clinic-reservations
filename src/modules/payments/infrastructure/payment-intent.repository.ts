import { Injectable } from '@nestjs/common';
import { PayableType, PaymentIntent, PaymentMethod, Prisma } from '@prisma/client';

export interface NewPaymentIntent {
  payerUserId: string;
  payableType: PayableType;
  payableId: string;
  amount: string;
  currency: string;
  idempotencyKey: string;
  /** File 12 Part 50: defaults to `PAY_AT_CLINIC` — every pre-existing call site is unaffected. */
  method?: PaymentMethod;
  /** Only for a partial-payment-capable payable (an appointment): the full price `amount` is a (possibly partial) payment toward. */
  fullAmount?: string;
}

@Injectable()
export class PaymentIntentRepository {
  create(db: Prisma.TransactionClient, input: NewPaymentIntent): Promise<PaymentIntent> {
    return db.paymentIntent.create({
      data: {
        payer_user_id: input.payerUserId,
        payable_type: input.payableType,
        payable_id: input.payableId,
        amount: input.amount,
        currency: input.currency,
        idempotency_key: input.idempotencyKey,
        method: input.method ?? 'PAY_AT_CLINIC',
        full_amount: input.fullAmount,
        status: 'CREATED',
      },
    });
  }

  /** Service fees collected: captured (not refunded) APPOINTMENT intents in the range. */
  async sumCapturedAppointmentFees(db: Prisma.TransactionClient, range: { from?: Date; to?: Date }): Promise<Prisma.Decimal> {
    const result = await db.paymentIntent.aggregate({
      _sum: { amount: true },
      where: {
        payable_type: 'APPOINTMENT',
        status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] },
        ...(range.from || range.to ? { created_at: { gte: range.from, lte: range.to } } : {}),
      },
    });
    return result._sum.amount ?? new Prisma.Decimal(0);
  }

  findById(db: Prisma.TransactionClient, id: string): Promise<PaymentIntent | null> {
    return db.paymentIntent.findUnique({ where: { id } });
  }

  /** Version-guarded `CREATED→CAPTURED`; `false` means a concurrent writer already moved this intent. */
  async markCaptured(db: Prisma.TransactionClient, id: string, currentVersion: number): Promise<boolean> {
    const result = await db.paymentIntent.updateMany({
      where: { id, version: currentVersion, status: 'CREATED' },
      data: { status: 'CAPTURED', version: { increment: 1 } },
    });
    return result.count === 1;
  }

  /**
   * File 12 Part 50.5: `CREATED→CANCELLED`, used when a hold expires while
   * an online payment against it is still unresolved — a webhook that
   * arrives afterward finds a terminal, non-`CREATED` intent and knows not
   * to confirm (Part 50.6's late-webhook race guard). `false` means the
   * intent already moved on its own (captured, or already cancelled).
   */
  async markCancelled(db: Prisma.TransactionClient, id: string, currentVersion: number): Promise<boolean> {
    const result = await db.paymentIntent.updateMany({
      where: { id, version: currentVersion, status: 'CREATED' },
      data: { status: 'CANCELLED', version: { increment: 1 } },
    });
    return result.count === 1;
  }

  /** Version-guarded `CAPTURED→(REFUNDED|PARTIALLY_REFUNDED)`; `false` means a concurrent writer already moved this intent. */
  async markRefunded(
    db: Prisma.TransactionClient,
    id: string,
    currentVersion: number,
    status: 'REFUNDED' | 'PARTIALLY_REFUNDED',
  ): Promise<boolean> {
    const result = await db.paymentIntent.updateMany({
      where: { id, version: currentVersion, status: 'CAPTURED' },
      data: { status, version: { increment: 1 } },
    });
    return result.count === 1;
  }

  /**
   * Reconciliation/cleanup finder: online Paymob (`CARD`, `MOBILE_WALLET` — File 12 Part 57) intents still `CREATED`, older than `olderThan`
   * (and newer than `newerThan` when given), with their latest attempt. `requireInitiatedAttempt`
   * limits it to intents that still have an unresolved (INITIATED) attempt.
   */
  findStalePendingOnline(
    db: Prisma.TransactionClient,
    params: { payableTypes: PayableType[]; olderThan: Date; newerThan?: Date; requireInitiatedAttempt: boolean; limit: number },
  ) {
    return db.paymentIntent.findMany({
      where: {
        status: 'CREATED',
        method: { in: ['CARD', 'MOBILE_WALLET'] },
        payable_type: { in: params.payableTypes },
        created_at: { lt: params.olderThan, ...(params.newerThan ? { gte: params.newerThan } : {}) },
        ...(params.requireInitiatedAttempt ? { payment_attempts: { some: { status: 'INITIATED' } } } : {}),
      },
      include: { payment_attempts: { orderBy: { created_at: 'desc' }, take: 1 } },
      orderBy: { created_at: 'asc' },
      take: params.limit,
    });
  }
}
