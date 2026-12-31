import { Injectable } from '@nestjs/common';
import { PayableType, PaymentIntent, PaymentIntentStatus, PaymentMethod, Prisma } from '@prisma/client';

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

const DOCTOR_NAME = { doctor: { select: { user: { select: { first_name: true, last_name: true } } } } } satisfies Prisma.DoctorClinicAffiliationSelect;
const BOOKED_SLOT = { select: { start_at: true, affiliation: { select: DOCTOR_NAME } } } satisfies Prisma.AppointmentSlotDefaultArgs;

/**
 * Everything "my payments" shows. Reads the appointment, hold and doctor name
 * for display only, the same exception `ListWalletTransactionsUseCase` makes.
 */
const PATIENT_PAYMENT_SELECT = {
  id: true,
  amount: true,
  currency: true,
  method: true,
  created_at: true,
  refunds: {
    select: { amount: true, reason: true, status: true, attempts: true, created_at: true, completed_at: true },
    where: { status: { not: 'FAILED' } },
    orderBy: { created_at: 'desc' },
    take: 1,
  },
  // A reschedule moves the intent to the new appointment, so the newest one is current.
  appointments: { select: { id: true, slot: BOOKED_SLOT }, orderBy: { created_at: 'desc' }, take: 1 },
  appointment_hold: { select: { slot: BOOKED_SLOT } },
  wallet_transactions: { select: { id: true }, where: { type: 'REFUND' }, take: 1 },
} satisfies Prisma.PaymentIntentSelect;

export type PatientPaymentRow = Prisma.PaymentIntentGetPayload<{ select: typeof PATIENT_PAYMENT_SELECT }>;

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

  /** One patient's service fees that were really collected in the app, newest first. */
  listPaidByPayer(
    db: Prisma.TransactionClient,
    params: { payerUserId: string; cursor?: { createdAt: string; id: string }; limit: number },
  ): Promise<PatientPaymentRow[]> {
    return db.paymentIntent.findMany({
      where: {
        payer_user_id: params.payerUserId,
        payable_type: 'APPOINTMENT',
        method: { not: 'PAY_AT_CLINIC' },
        status: { in: ['CAPTURED', 'SETTLED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
        ...(params.cursor && {
          OR: [
            { created_at: { lt: new Date(params.cursor.createdAt) } },
            { created_at: new Date(params.cursor.createdAt), id: { lt: params.cursor.id } },
          ],
        }),
      },
      select: PATIENT_PAYMENT_SELECT,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: params.limit,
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

  /** The method of the latest attempt. Leaves `version` alone: it is not a state change. */
  async updateMethod(db: Prisma.TransactionClient, id: string, method: PaymentMethod): Promise<void> {
    await db.paymentIntent.updateMany({ where: { id, status: 'CREATED' }, data: { method } });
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

  /**
   * Version-guarded `(CREATED|CANCELLED)→CAPTURED` for money that arrived
   * after the hold was gone. `CANCELLED` is the usual case: the hold-expiry
   * sweep cancels the intent within a minute of the hold expiring.
   */
  async markCapturedLate(db: Prisma.TransactionClient, id: string, currentVersion: number): Promise<boolean> {
    const result = await db.paymentIntent.updateMany({
      where: { id, version: currentVersion, status: { in: ['CREATED', 'CANCELLED'] } },
      data: { status: 'CAPTURED', version: { increment: 1 } },
    });
    return result.count === 1;
  }

  /** Bumps the version of a `CAPTURED` intent so only one refund request wins; `false` means a concurrent writer moved it. */
  async lockForRefund(db: Prisma.TransactionClient, id: string, currentVersion: number): Promise<boolean> {
    const result = await db.paymentIntent.updateMany({
      where: { id, version: currentVersion, status: 'CAPTURED' },
      data: { version: { increment: 1 } },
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
   * Reconciliation/cleanup finder: online (`CARD`, `MOBILE_WALLET` — File 12 Part 57) intents in one of `statuses`, older than `olderThan`
   * (and newer than `newerThan` when given), newest first, with every unresolved (`INITIATED`) attempt.
   * `requireInitiatedAttempt` leaves out intents that have none.
   */
  findStalePendingOnline(
    db: Prisma.TransactionClient,
    params: { payableTypes: PayableType[]; statuses: PaymentIntentStatus[]; olderThan: Date; newerThan?: Date; requireInitiatedAttempt: boolean; limit: number },
  ) {
    return db.paymentIntent.findMany({
      where: {
        status: { in: params.statuses },
        method: { in: ['CARD', 'MOBILE_WALLET'] },
        payable_type: { in: params.payableTypes },
        created_at: { lt: params.olderThan, ...(params.newerThan ? { gte: params.newerThan } : {}) },
        ...(params.requireInitiatedAttempt ? { payment_attempts: { some: { status: 'INITIATED' } } } : {}),
      },
      include: { payment_attempts: { where: { status: 'INITIATED' }, orderBy: { created_at: 'desc' } } },
      orderBy: { created_at: 'desc' },
      take: params.limit,
    });
  }
}
