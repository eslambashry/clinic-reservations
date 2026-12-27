import { Injectable } from '@nestjs/common';
import { LabOrder, LabOrderStatus, Prisma } from '@prisma/client';
import { updateWithOptimisticLock } from '../../../shared/kernel/prisma/optimistic-lock';

export interface NewLabOrder {
  patientId: string;
  labBranchId: string;
  prescriptionId?: string;
  collectionType: 'VISIT' | 'HOME_COLLECTION';
  /** File 12 Part 51 — provider clinical requests, all optional/null for the existing patient-originated path. */
  doctorId?: string;
  createdByUserId?: string;
  appointmentId?: string;
  batchId?: string;
}

export interface FlatLabQuote {
  totalPrice: string;
  currency: string;
  appointmentAt: Date;
  prepInstructions: string;
  queueNumber: number;
}

export interface LabOrderRejection {
  reason: string;
  note: string | null;
}

export interface ListOrdersCursor {
  createdAt: string;
  id: string;
}

export interface ListOrdersPage {
  ownVisitsOnly?: boolean;
  cursor?: ListOrdersCursor;
  limit: number;
  sortDirection: 'asc' | 'desc';
  status?: LabOrderStatus;
  patientId?: string;
}

/** Keyset cursor filter, direction-aware — mirrors `PharmacyOrderRepository`'s own helper exactly. */
function cursorFilter(cursor: ListOrdersCursor | undefined, direction: 'asc' | 'desc'): Prisma.LabOrderWhereInput[] {
  if (!cursor) {
    return [];
  }
  const createdAt = new Date(cursor.createdAt);
  return direction === 'asc'
    ? [{ OR: [{ created_at: { gt: createdAt } }, { created_at: createdAt, id: { gt: cursor.id } }] }]
    : [{ OR: [{ created_at: { lt: createdAt } }, { created_at: createdAt, id: { lt: cursor.id } }] }];
}

@Injectable()
export class LabOrderRepository {
  /** Public organization names of assigned branches; one query per read page. */
  async findBrandNamesByBranchIds(db: Prisma.TransactionClient, ids: readonly (string | null)[]): Promise<Map<string, string>> {
    const branchIds = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (branchIds.length === 0) return new Map();

    const rows = await db.labBranch.findMany({
      where: { id: { in: branchIds } },
      select: { id: true, laboratory: { select: { brand_name: true, legal_name: true } } },
    });
    const names = new Map<string, string>();
    for (const row of rows) {
      const name = row.laboratory.brand_name.trim() || row.laboratory.legal_name.trim();
      if (name) names.set(row.id, name);
    }
    return names;
  }

  create(db: Prisma.TransactionClient, input: NewLabOrder): Promise<LabOrder> {
    return db.labOrder.create({
      data: {
        patient_id: input.patientId,
        lab_branch_id: input.labBranchId,
        prescription_id: input.prescriptionId,
        collection_type: input.collectionType,
        doctor_id: input.doctorId,
        created_by_user_id: input.createdByUserId,
        appointment_id: input.appointmentId,
        batch_id: input.batchId,
      },
    });
  }

  findById(db: Prisma.TransactionClient, id: string): Promise<LabOrder | null> {
    return db.labOrder.findUnique({ where: { id } });
  }

  /** File 12 Part 51: the ordering doctor's provider-originated lab orders, scoped/paginated for provider history. */
  findByDoctorId(
    db: Prisma.TransactionClient,
    doctorUserId: string,
    page: ListOrdersPage,
    createdByUserId?: string,
  ): Promise<LabOrder[]> {
    return db.labOrder.findMany({
      where: {
        AND: [
          { doctor_id: doctorUserId },
          ...(page.ownVisitsOnly ? [
            { OR: [{ appointment_id: null }, { appointment: { booked_for_name: null } }] },
            { OR: [{ prescription_id: null }, { prescription: { OR: [{ appointment_id: null }, { appointment: { booked_for_name: null } }] } }] },
          ] : []),
          ...(createdByUserId ? [{ created_by_user_id: createdByUserId }] : []),
          ...(page.patientId ? [{ patient_id: page.patientId }] : []),
          ...(page.status ? [{ status: page.status }] : []),
          ...cursorFilter(page.cursor, page.sortDirection),
        ],
      },
      orderBy: [{ created_at: page.sortDirection }, { id: page.sortDirection }],
      take: page.limit,
    });
  }

  findForPatient(db: Prisma.TransactionClient, patientId: string, page: ListOrdersPage): Promise<LabOrder[]> {
    return db.labOrder.findMany({
      where: {
        AND: [{ patient_id: patientId }, ...(page.status ? [{ status: page.status }] : []), ...cursorFilter(page.cursor, page.sortDirection)],
      },
      orderBy: [{ created_at: page.sortDirection }, { id: page.sortDirection }],
      take: page.limit,
    });
  }

  /** The lab-staff queue: every order assigned to this branch (a lab order is assigned to exactly one branch at creation — no broadcast/claim step like pharmacy's). */
  findForBranch(db: Prisma.TransactionClient, branchId: string, page: ListOrdersPage): Promise<LabOrder[]> {
    return db.labOrder.findMany({
      where: {
        AND: [{ lab_branch_id: branchId }, ...(page.status ? [{ status: page.status }] : []), ...cursorFilter(page.cursor, page.sortDirection)],
      },
      orderBy: [{ created_at: page.sortDirection }, { id: page.sortDirection }],
      take: page.limit,
    });
  }

  /** Every order this branch has ever owned, unpaginated — backs `ListLabAuditUseCase`, mirroring `PharmacyOrderRepository.findAllForBranch`. */
  findAllForBranch(db: Prisma.TransactionClient, branchId: string): Promise<LabOrder[]> {
    return db.labOrder.findMany({ where: { lab_branch_id: branchId } });
  }

  async setStatus(db: Prisma.TransactionClient, id: string, currentVersion: number, status: LabOrderStatus): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, { status });
  }

  /** `REQUESTED --> QUOTED`, setting the flat quote + the patient's queue slot for the day. */
  async submitQuote(db: Prisma.TransactionClient, id: string, currentVersion: number, quote: FlatLabQuote): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, {
      status: 'QUOTED',
      total_price: quote.totalPrice,
      currency: quote.currency,
      appointment_at: quote.appointmentAt,
      prep_instructions: quote.prepInstructions,
      queue_number: quote.queueNumber,
      quoted_at: new Date(),
    });
  }

  /** `QUOTED --> AWAITING_SAMPLE`, issuing the booking code — the transition the dashboard's own mock never implements. */
  async confirmBooking(db: Prisma.TransactionClient, id: string, currentVersion: number, bookingCode: string): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, {
      status: 'AWAITING_SAMPLE',
      booking_code: bookingCode,
    });
  }

  async rescheduleAppointment(db: Prisma.TransactionClient, id: string, currentVersion: number, appointmentAt: Date): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, { appointment_at: appointmentAt });
  }

  async setRecollectionRequired(db: Prisma.TransactionClient, id: string, currentVersion: number, required: boolean): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, { recollection_required: required });
  }

  /**
   * A rejected sample sets `recollection_required` and, if analysis had
   * already started, reverts the order back to `AWAITING_SAMPLE` — both in
   * one `updateWithOptimisticLock` call (never two sequential calls against
   * the same row/version in one transaction, which would spuriously 409 on
   * the second call since the first already incremented `version`).
   */
  async rejectSample(db: Prisma.TransactionClient, id: string, currentVersion: number, revertToAwaitingSample: boolean): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, {
      recollection_required: true,
      ...(revertToAwaitingSample ? { status: 'AWAITING_SAMPLE' as const } : {}),
    });
  }

  async rejectOrder(db: Prisma.TransactionClient, id: string, currentVersion: number, rejection: LabOrderRejection): Promise<void> {
    await updateWithOptimisticLock(db.labOrder, id, currentVersion, {
      status: 'REJECTED',
      rejection_reason: rejection.reason,
      rejection_note: rejection.note,
      rejected_at: new Date(),
    });
  }
}
