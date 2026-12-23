import { Injectable } from '@nestjs/common';
import { Prisma, Refund, RefundStatus } from '@prisma/client';

export interface NewRefund {
  paymentIntentId: string;
  amount: string;
  reason?: string;
  status: RefundStatus;
}

@Injectable()
export class RefundRepository {
  create(db: Prisma.TransactionClient, input: NewRefund): Promise<Refund> {
    return db.refund.create({
      data: {
        payment_intent_id: input.paymentIntentId,
        amount: input.amount,
        reason: input.reason,
        status: input.status,
      },
    });
  }

  /** A refund already requested or done for this intent (`FAILED` means no money moved, so a new one is allowed). */
  findOpenByPaymentIntentId(db: Prisma.TransactionClient, paymentIntentId: string): Promise<Refund | null> {
    return db.refund.findFirst({ where: { payment_intent_id: paymentIntentId, status: { not: RefundStatus.FAILED } } });
  }

  /**
   * Refunds the worker should send now, oldest first. `attempts > 0` on the
   * `PROCESSING` branch keeps out rows written before File 12 Part 59, which
   * used that status without ever being claimed.
   */
  findDue(db: Prisma.TransactionClient, params: { now: Date; staleBefore: Date; limit: number }): Promise<Refund[]> {
    return db.refund.findMany({
      where: {
        OR: [
          { status: RefundStatus.REQUESTED, OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: params.now } }] },
          { status: RefundStatus.PROCESSING, attempts: { gt: 0 }, updated_at: { lt: params.staleBefore } },
        ],
      },
      orderBy: { created_at: 'asc' },
      take: params.limit,
    });
  }

  /** Version-guarded: `false` means another worker took this refund. */
  async claim(db: Prisma.TransactionClient, id: string, currentVersion: number): Promise<boolean> {
    const result = await db.refund.updateMany({
      where: { id, version: currentVersion, status: { in: [RefundStatus.REQUESTED, RefundStatus.PROCESSING] } },
      data: { status: RefundStatus.PROCESSING, attempts: { increment: 1 }, version: { increment: 1 } },
    });
    return result.count === 1;
  }

  async releaseForRetry(
    db: Prisma.TransactionClient,
    id: string,
    currentVersion: number,
    fields: { nextAttemptAt: Date; lastError: string },
  ): Promise<void> {
    await db.refund.updateMany({
      where: { id, version: currentVersion, status: RefundStatus.PROCESSING },
      data: { status: RefundStatus.REQUESTED, next_attempt_at: fields.nextAttemptAt, last_error: fields.lastError, version: { increment: 1 } },
    });
  }

  async markCompleted(
    db: Prisma.TransactionClient,
    id: string,
    currentVersion: number,
    fields: { gatewayRefundReference?: string; completedAt: Date },
  ): Promise<boolean> {
    const result = await db.refund.updateMany({
      where: { id, version: currentVersion, status: RefundStatus.PROCESSING },
      data: {
        status: RefundStatus.COMPLETED,
        gateway_refund_reference: fields.gatewayRefundReference,
        completed_at: fields.completedAt,
        next_attempt_at: null,
        last_error: null,
        version: { increment: 1 },
      },
    });
    return result.count === 1;
  }

  /** Money still owed back to patients (not date-filtered: a debt does not age out of a report). */
  async sumPending(db: Prisma.TransactionClient): Promise<Prisma.Decimal> {
    const result = await db.refund.aggregate({
      where: { status: { in: [RefundStatus.REQUESTED, RefundStatus.PROCESSING] } },
      _sum: { amount: true },
    });
    return result._sum.amount ?? new Prisma.Decimal(0);
  }

  /**
   * Only `COMPLETED` refunds count toward the finance summary — a
   * `REQUESTED`/`PROCESSING`/`FAILED` row is money that never left the platform, so
   * including it would overstate refunds against real commission/provider
   * totals.
   */
  async sumCompleted(db: Prisma.TransactionClient, filter: { from?: Date; to?: Date }): Promise<Prisma.Decimal> {
    const createdAt: Prisma.DateTimeFilter = {};
    if (filter.from) {
      createdAt.gte = filter.from;
    }
    if (filter.to) {
      createdAt.lte = filter.to;
    }

    const result = await db.refund.aggregate({
      where: {
        status: RefundStatus.COMPLETED,
        ...(filter.from || filter.to ? { created_at: createdAt } : {}),
      },
      _sum: { amount: true },
    });

    return result._sum.amount ?? new Prisma.Decimal(0);
  }
}
