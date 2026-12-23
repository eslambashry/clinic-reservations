import { Inject, Injectable } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import { decodeCursor, encodeCursor } from '../../../shared/core/pagination/cursor.util';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { PatientPaymentRow, PaymentIntentRepository } from '../infrastructure/payment-intent.repository';

interface MyPaymentsCursor {
  c: string;
  i: string;
}

export interface ListMyPaymentsInput {
  userId: string;
  cursor?: string;
  limit: number;
}

export type MyPaymentStatus = 'PAID' | 'REFUND_PENDING' | 'REFUNDED';

export interface MyPaymentRefund {
  amount: string;
  /** `HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED`, `DOCTOR_CANCELLED` or (older rows) `APPOINTMENT_CANCELLED`. */
  reason: string | null;
  /** `ORIGINAL_METHOD`: the card / e-wallet that paid. `APP_BALANCE`: older refunds credited in the app. `null`: not recorded. */
  destination: 'ORIGINAL_METHOD' | 'APP_BALANCE' | null;
  requestedAt: string;
  completedAt: string | null;
}

export interface MyPayment {
  id: string;
  /** Fixed 2-decimal string. */
  amount: string;
  currency: string;
  method: PaymentMethod;
  status: MyPaymentStatus;
  paidAt: string;
  /** `null` when the payment never became a booking. */
  appointmentId: string | null;
  doctorName: string | null;
  appointmentStartAt: string | null;
  refund: MyPaymentRefund | null;
}

export interface ListMyPaymentsResult {
  payments: MyPayment[];
  nextCursor: string | null;
}

/**
 * `GET /v1/payments/mine` (File 12 Part 59): the service fees the patient
 * actually paid, each with its refund. Unfinished and failed payments took no
 * money, so they are left out.
 */
@Injectable()
export class ListMyPaymentsUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PaymentIntentRepository) private readonly paymentIntents: PaymentIntentRepository,
  ) {}

  async execute(input: ListMyPaymentsInput): Promise<ListMyPaymentsResult> {
    const cursor = decodeCursor<MyPaymentsCursor>(input.cursor);
    const rows = await this.paymentIntents.listPaidByPayer(this.prisma, {
      payerUserId: input.userId,
      cursor: cursor ? { createdAt: cursor.c, id: cursor.i } : undefined,
      limit: input.limit,
    });
    const last = rows.at(-1);
    return {
      payments: rows.map(toMyPayment),
      nextCursor:
        rows.length === input.limit && last ? encodeCursor<MyPaymentsCursor>({ c: last.created_at.toISOString(), i: last.id }) : null,
    };
  }
}

function toMyPayment(row: PatientPaymentRow): MyPayment {
  const appointment = row.appointments.at(0);
  // A payment that arrived too late has no appointment; the hold still says which doctor and time it was for.
  const slot = appointment?.slot ?? row.appointment_hold?.slot;
  const doctor = slot?.affiliation.doctor.user;
  const refund = row.refunds.at(0);

  return {
    id: row.id,
    amount: row.amount.toFixed(2),
    currency: row.currency,
    method: row.method,
    status: refund ? (refund.status === 'COMPLETED' ? 'REFUNDED' : 'REFUND_PENDING') : 'PAID',
    paidAt: row.created_at.toISOString(),
    appointmentId: appointment?.id ?? null,
    doctorName: doctor ? [doctor.first_name, doctor.last_name].filter(Boolean).join(' ') || null : null,
    appointmentStartAt: slot?.start_at.toISOString() ?? null,
    refund: refund
      ? {
          amount: refund.amount.toFixed(2),
          reason: refund.reason,
          destination: refundDestination(row, refund),
          requestedAt: refund.created_at.toISOString(),
          completedAt: refund.status === 'COMPLETED' ? (refund.completed_at ?? refund.created_at).toISOString() : null,
        }
      : null,
  };
}

function refundDestination(row: PatientPaymentRow, refund: PatientPaymentRow['refunds'][number]): MyPaymentRefund['destination'] {
  if (row.wallet_transactions.length > 0) {
    return 'APP_BALANCE';
  }
  // Rows from before Part 59 were marked completed without a gateway call; don't claim they reached the card.
  return refund.status === 'REQUESTED' || refund.attempts > 0 ? 'ORIGINAL_METHOD' : null;
}
