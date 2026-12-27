import { Injectable } from '@nestjs/common';
import { FulfillmentType, PharmacyOrder, PharmacyOrderRejectionReason, PharmacyOrderStatus, Prisma, RoleContextType } from '@prisma/client';
import { updateWithOptimisticLock } from '../../../shared/kernel/prisma/optimistic-lock';
import { TERMINAL_PHARMACY_ORDER_STATUSES } from '../domain/pharmacy-order.rules';

export interface NewPharmacyOrder {
  prescriptionId: string;
  patientId: string;
  fulfillmentType: FulfillmentType;
  appointmentId?: string;
  handoverClinicBranchId?: string;
  createdByUserId?: string;
  createdByRole?: RoleContextType;
}

export interface FlatQuote {
  totalPrice: string;
  currency: string;
  estimatedReadyMinutes: number | null;
  note: string | null;
}

export interface OrderRejection {
  reason: PharmacyOrderRejectionReason;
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
  status?: PharmacyOrderStatus;
  patientId?: string;
}

/** Keyset cursor filter, direction-aware — factored out so both list queries below build it identically. */
function cursorFilter(cursor: ListOrdersCursor | undefined, direction: 'asc' | 'desc'): Prisma.PharmacyOrderWhereInput[] {
  if (!cursor) {
    return [];
  }
  const createdAt = new Date(cursor.createdAt);
  return direction === 'asc'
    ? [{ OR: [{ created_at: { gt: createdAt } }, { created_at: createdAt, id: { gt: cursor.id } }] }]
    : [{ OR: [{ created_at: { lt: createdAt } }, { created_at: createdAt, id: { lt: cursor.id } }] }];
}

function publicPharmacyName(pharmacy: { brand_name: string; legal_name: string }): string {
  return pharmacy.brand_name.trim() || pharmacy.legal_name.trim();
}

@Injectable()
export class PharmacyOrderRepository {
  /** Public organization names of assigned branches; one query per read page. */
  async findBrandNamesByBranchIds(db: Prisma.TransactionClient, ids: readonly (string | null)[]): Promise<Map<string, string>> {
    const branchIds = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (branchIds.length === 0) return new Map();

    const rows = await db.pharmacyBranch.findMany({
      where: { id: { in: branchIds } },
      select: { id: true, pharmacy: { select: { brand_name: true, legal_name: true } } },
    });
    const names = new Map<string, string>();
    for (const row of rows) {
      const name = publicPharmacyName(row.pharmacy);
      if (name) names.set(row.id, name);
    }
    return names;
  }

  /**
   * Routing is distinct from assignment. For already-authorized unassigned
   * orders, return a public name only if all persisted broadcasts
   * went to one pharmacy organization (possibly through multiple branches).
   * Compare organization IDs, never potentially identical display names.
   * Historical declines/timeouts still prove where the order was sent.
   */
  async findSingleRoutedNamesByOrderIds(db: Prisma.TransactionClient, ids: readonly string[]): Promise<Map<string, string>> {
    const orderIds = [...new Set(ids)];
    if (orderIds.length === 0) return new Map();

    const routes = await db.pharmacyOrderBroadcast.findMany({
      where: { pharmacy_order_id: { in: orderIds } },
      select: {
        pharmacy_order_id: true,
        pharmacy_branch: {
          select: { pharmacy_id: true, pharmacy: { select: { brand_name: true, legal_name: true } } },
        },
      },
    });
    const destinations = new Map<string, { id: string; name: string } | null>();
    for (const route of routes) {
      const orderId = route.pharmacy_order_id;
      const branch = route.pharmacy_branch;
      const previous = destinations.get(orderId);
      if (previous === undefined) {
        destinations.set(orderId, { id: branch.pharmacy_id, name: publicPharmacyName(branch.pharmacy) });
      } else if (previous !== null && previous.id !== branch.pharmacy_id) {
        destinations.set(orderId, null);
      }
    }

    const names = new Map<string, string>();
    for (const [id, destination] of destinations) {
      if (destination?.name) names.set(id, destination.name);
    }
    return names;
  }

  /** Hold routing stable while reading/signing or reviewing the linked prescription. */
  async lockForPrescriptionAccess(db: Prisma.TransactionClient, id: string): Promise<void> {
    await db.$queryRaw`SELECT id FROM pharmacy_orders WHERE id = ${id}::uuid FOR UPDATE`;
  }
  /** Terminal broadcast history without access to another branch's claimed work. */
  findUnassignedTerminalForBranch(db: Prisma.TransactionClient, id: string, branchId: string): Promise<PharmacyOrder | null> {
    return db.pharmacyOrder.findFirst({
      where: {
        id,
        pharmacy_branch_id: null,
        OR: [
          { status: 'CANCELLED', broadcasts: { some: { pharmacy_branch_id: branchId } } },
          { status: { in: ['RECEIVED', 'REJECTED'] }, broadcasts: { some: { pharmacy_branch_id: branchId, response: 'DECLINED' } } },
        ],
      },
    });
  }

  /** The caller holds the order row lock and has recorded this branch's decline. */
  async closeIfEveryBranchDeclined(db: Prisma.TransactionClient, id: string): Promise<boolean> {
    const result = await db.pharmacyOrder.updateMany({
      where: {
        id, status: 'RECEIVED', pharmacy_branch_id: null,
        broadcasts: {
          some: { response: 'DECLINED' },
          none: { OR: [{ response: null }, { response: { not: 'DECLINED' } }] },
        },
      },
      data: { status: 'REJECTED', rejected_at: new Date(), version: { increment: 1 } },
    });
    return result.count === 1;
  }

  create(db: Prisma.TransactionClient, input: NewPharmacyOrder): Promise<PharmacyOrder> {
    return db.pharmacyOrder.create({
      data: {
        prescription_id: input.prescriptionId,
        patient_id: input.patientId,
        fulfillment_type: input.fulfillmentType,
        appointment_id: input.appointmentId,
        handover_clinic_branch_id: input.handoverClinicBranchId,
        created_by_user_id: input.createdByUserId,
        created_by_role: input.createdByRole,
      },
    });
  }

  /** Any active order, including older rows hidden by a newer terminal order. Caller holds the prescription lock. */
  findActiveByPrescriptionId(db: Prisma.TransactionClient, prescriptionId: string): Promise<PharmacyOrder | null> {
    return db.pharmacyOrder.findFirst({
      where: { prescription_id: prescriptionId, status: { notIn: TERMINAL_PHARMACY_ORDER_STATUSES } },
    });
  }

  findById(db: Prisma.TransactionClient, id: string): Promise<PharmacyOrder | null> {
    return db.pharmacyOrder.findUnique({ where: { id } });
  }

  /**
   * File 11 line 456, verbatim: the first-accept-wins mechanism. A 0-row
   * result means either another branch already claimed this order, or the
   * caller's `currentVersion` is stale — both collapse to the same
   * `ORDER_ALREADY_CLAIMED` outcome from the caller's perspective, so this
   * returns a plain boolean rather than distinguishing them.
   */
  async claimForBranch(db: Prisma.TransactionClient, id: string, currentVersion: number, branchId: string): Promise<boolean> {
    const result = await db.pharmacyOrder.updateMany({
      where: {
        id, version: currentVersion, pharmacy_branch_id: null, status: 'RECEIVED',
        broadcasts: { some: { pharmacy_branch_id: branchId, response: null } },
      },
      data: { pharmacy_branch_id: branchId, status: 'UNDER_REVIEW', version: { increment: 1 } },
    });
    return result.count === 1;
  }

  /** Version-guarded — lifecycle mutations are single-actor writes, so the shared optimistic-lock helper is sufficient. */
  async setStatus(db: Prisma.TransactionClient, id: string, currentVersion: number, status: PharmacyOrderStatus): Promise<void> {
    await updateWithOptimisticLock(db.pharmacyOrder, id, currentVersion, { status });
  }

  /** `UNDER_REVIEW --> ACCEPTED` with the pharmacist's flat price and optional note. */
  async submitQuote(db: Prisma.TransactionClient, id: string, currentVersion: number, quote: FlatQuote): Promise<void> {
    await updateWithOptimisticLock(db.pharmacyOrder, id, currentVersion, {
      status: 'ACCEPTED',
      total_price: quote.totalPrice,
      currency: quote.currency,
      estimated_ready_minutes: quote.estimatedReadyMinutes,
      staff_note: quote.note,
      quoted_at: new Date(),
    });
  }

  /** `UNDER_REVIEW --> REJECTED`, pharmacy-staff-initiated (distinct from the patient's substitution-reject path). */
  async rejectOrder(db: Prisma.TransactionClient, id: string, currentVersion: number, rejection: OrderRejection): Promise<void> {
    await updateWithOptimisticLock(db.pharmacyOrder, id, currentVersion, {
      status: 'REJECTED',
      rejection_reason: rejection.reason,
      rejection_note: rejection.note,
      rejected_at: new Date(),
    });
  }

  /**
   * The pharmacy-staff queue: orders this branch has already claimed, plus
   * orders currently broadcast to it that it hasn't responded to yet (the
   * "incoming, needs accept/decline" set) — no query for this existed
   * anywhere before (File 12 Part 39 item 11 named it as a future pass).
   * Keyset-paginated on (created_at, id), same convention as
   * `ListPrescriptionsUseCase`.
   */
  async findForBranch(db: Prisma.TransactionClient, branchId: string, page: ListOrdersPage): Promise<PharmacyOrder[]> {
    const declined = { pharmacy_branch_id: branchId, response: 'DECLINED' } as const;
    const received = { pharmacy_branch_id: branchId, response: null };
    const addressed = { pharmacy_branch_id: branchId };
    const assigned: Prisma.PharmacyOrderWhereInput = {
      pharmacy_branch_id: branchId,
      ...(page.status ? { status: page.status } : {}),
    };
    const visible: Prisma.PharmacyOrderWhereInput[] = [assigned];
    if (!page.status || page.status === 'RECEIVED') {
      visible.push({ status: 'RECEIVED', pharmacy_branch_id: null, broadcasts: { some: received } });
    }
    if (!page.status || page.status === 'REJECTED') {
      visible.push({ status: { in: ['RECEIVED', 'REJECTED'] }, pharmacy_branch_id: null, broadcasts: { some: declined } });
    }
    if (!page.status || page.status === 'CANCELLED') {
      visible.push({ status: 'CANCELLED', pharmacy_branch_id: null, broadcasts: { some: addressed } });
    }
    const rows = await db.pharmacyOrder.findMany({
      where: {
        AND: [
          { OR: visible },
          ...cursorFilter(page.cursor, page.sortDirection),
        ],
      },
      orderBy: [{ created_at: page.sortDirection }, { id: page.sortDirection }],
      take: page.limit,
      include: { broadcasts: { where: addressed, select: { response: true } } },
    });
    return rows.map(({ broadcasts, ...order }) =>
      order.status === 'RECEIVED' && order.pharmacy_branch_id === null && broadcasts.some((b) => b.response === 'DECLINED')
        ? { ...order, status: 'REJECTED' }
        : order,
    );
  }

  /** The patient's own orders — no cross-patient visibility, same convention as appointments' own list endpoint. */
  findForPatient(db: Prisma.TransactionClient, patientId: string, page: ListOrdersPage): Promise<PharmacyOrder[]> {
    return db.pharmacyOrder.findMany({
      where: {
        AND: [{ patient_id: patientId }, ...(page.status ? [{ status: page.status }] : []), ...cursorFilter(page.cursor, page.sortDirection)],
      },
      orderBy: [{ created_at: page.sortDirection }, { id: page.sortDirection }],
      take: page.limit,
    });
  }

  /** Provider order history; assistant reads are narrowed to orders they submitted. */
  findForDoctor(db: Prisma.TransactionClient, doctorUserId: string, page: ListOrdersPage, createdByUserId?: string): Promise<PharmacyOrder[]> {
    return db.pharmacyOrder.findMany({
      where: {
        AND: [
          { prescription: { doctor_id: doctorUserId } },
          ...(page.ownVisitsOnly ? [
            { OR: [{ appointment_id: null }, { appointment: { booked_for_name: null } }] },
            { prescription: { OR: [{ appointment_id: null }, { appointment: { booked_for_name: null } }] } },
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

  /**
   * Every order this branch currently owns, unpaginated — backs
   * `ListPharmacyAuditUseCase` (2026-08-29), which needs the full set to
   * enrich this branch's `audit_logs` rows against, not a queue page.
   * MVP-scale query, same "not a performance target" tradeoff already
   * documented on `ListPharmacyOrdersUseCase`'s per-row enrichment.
   */
  findAllForBranch(db: Prisma.TransactionClient, branchId: string): Promise<PharmacyOrder[]> {
    return db.pharmacyOrder.findMany({ where: { pharmacy_branch_id: branchId } });
  }
}
