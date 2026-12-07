import { Inject, Injectable } from '@nestjs/common';
import { PharmacyOrderRejectionReason, PharmacyOrderStatus } from '@prisma/client';
import { GetActiveRoleMembershipUseCase } from '../../identity-auth/application/get-active-role-membership.use-case';
import { AuditService } from '../../audit/application/audit.service';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { PharmacyOrderBroadcastRepository } from '../infrastructure/pharmacy-order-broadcast.repository';
import { PharmacyOrderRepository } from '../infrastructure/pharmacy-order.repository';

/** UNDER_REVIEW (pre-quote) or ACCEPTED (priced, before fulfillment starts) — matches the staff dashboard's rejectable set. */
const REJECTABLE_STATUSES: PharmacyOrderStatus[] = ['UNDER_REVIEW', 'ACCEPTED'];

export interface RejectPharmacyOrderInput {
  /** Required for this (PHARMACY_STAFF) path — optional at the DTO layer only because the route is shared with the PATIENT substitution-reject path, which sends no body at all. */
  reason?: PharmacyOrderRejectionReason;
  note?: string;
}

export interface RejectPharmacyOrderResult {
  pharmacyOrderId: string;
  /** Global status; a branch decline only closes an unclaimed order after all routes decline. */
  status: PharmacyOrderStatus;
}

/**
 * 2026-08-29 addition — `PHARMACY_STAFF` decides against an order the
 * dashboard's UI never distinguishes by claim state (same "no separate
 * accept step" reasoning as `submit-pharmacy-order-quote.use-case.ts`):
 *
 * - This branch's own broadcast row is still unresponded: this is a
 *   decline is branch-local unless all recipients explicitly decline.
 * - Already claimed by this branch, still `UNDER_REVIEW` (not yet quoted):
 *   this is the original whole-order **reject** (`--> REJECTED`, File 11
 *   Part 14), the flow the old item-based quote endpoint used to reach only
 *   indirectly (`422 NO_ITEMS_AVAILABLE` when every item was `UNAVAILABLE` —
 *   impossible now that quoting has no items).
 * - Already `ACCEPTED` (priced, before fulfillment starts): staff may still
 *   pull the order back here (for example when stock changes) — same
 *   `--> REJECTED` transition, just from one status later.
 *   Both claimed-order branches require `reason`/`note`, persisted here.
 *
 * Distinct from `RejectPharmacyOrderSubstitutionUseCase` (patient-initiated,
 * no body, `SUBSTITUTION_PROPOSED --> REJECTED`) — the controller dispatches
 * between the two by the caller's role, since both hang off `POST .../reject`.
 */
@Injectable()
export class RejectPharmacyOrderUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PharmacyOrderRepository) private readonly pharmacyOrders: PharmacyOrderRepository,
    @Inject(PharmacyOrderBroadcastRepository) private readonly broadcasts: PharmacyOrderBroadcastRepository,
    @Inject(GetActiveRoleMembershipUseCase) private readonly getActiveRoleMembership: GetActiveRoleMembershipUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async execute(pharmacyOrderId: string, input: RejectPharmacyOrderInput, actor: AccessTokenPayload, broadcastOnly = false): Promise<RejectPharmacyOrderResult> {
    const membership = await this.getActiveRoleMembership.executeByRoleMembershipId(actor.roleMembershipId, 'PHARMACY_STAFF');
    if (!membership || !membership.contextId) {
      throw new ForbiddenError('FORBIDDEN', 'هذا الحساب غير مرتبط بفرع صيدلية نشِط.');
    }
    const branchId = membership.contextId;

    return this.prisma.$transaction(async (tx) => {
      await this.pharmacyOrders.lockForPrescriptionAccess(tx, pharmacyOrderId);
      const order = await this.pharmacyOrders.findById(tx, pharmacyOrderId);
      if (!order) {
        throw new NotFoundError('PharmacyOrder', pharmacyOrderId);
      }

      // Keyed off the broadcast row's own state, not the order's current claim
      // status: a branch that never got around to responding can still
      // decline even after another branch won the race in the meantime
      // (File 11 line 456 — multiple simultaneous broadcasts are normal;
      // same behavior the original, now-unused `DeclinePharmacyOrderBroadcastUseCase` had).
      const broadcast = await this.broadcasts.findByOrderAndBranch(tx, pharmacyOrderId, branchId);
      if (broadcast && broadcast.response === null) {
        const declined = await this.broadcasts.markResponded(tx, broadcast.id, 'DECLINED');
        if (!declined) {
          throw new ConflictError('BROADCAST_ALREADY_RESPONDED', 'سبق لهذا الفرع الرد على هذا الطلب.');
        }

        await this.audit.record(tx, {
          actorUserId: actor.sub,
          actorRoleMembershipId: actor.roleMembershipId,
          action: 'pharmacy-fulfillment.pharmacy-order-broadcast.decline',
          resourceType: 'pharmacy_order',
          resourceId: pharmacyOrderId,
        });

        if (order.status === 'RECEIVED' && !order.pharmacy_branch_id &&
          await this.pharmacyOrders.closeIfEveryBranchDeclined(tx, pharmacyOrderId)) {
          await this.outbox.emit(tx, 'PharmacyOrderRejected', { pharmacyOrderId, patientId: order.patient_id });
          if (order.created_by_user_id) {
            await this.outbox.emit(tx, 'ProviderPharmacyOrderStatusChanged', {
              pharmacyOrderId, status: 'REJECTED', recipientUserId: order.created_by_user_id,
            });
          }
          return { pharmacyOrderId, status: 'REJECTED' as const };
        }
        return { pharmacyOrderId, status: order.status };
      }

      if (broadcastOnly) {
        if (!broadcast) throw new NotFoundError('PharmacyOrderBroadcast', pharmacyOrderId);
        throw new ConflictError('BROADCAST_ALREADY_RESPONDED', 'سبق لهذا الفرع الرد على هذا الطلب.');
      }
      if (order.pharmacy_branch_id !== branchId) {
        throw new NotFoundError('PharmacyOrder', pharmacyOrderId);
      }
      if (!REJECTABLE_STATUSES.includes(order.status)) {
        throw new BusinessRuleError('PHARMACY_ORDER_NOT_REJECTABLE', 'هذا الطلب ليس في انتظار قرار.');
      }
      const reason = input.reason;
      if (!reason) {
        throw new BusinessRuleError('REJECTION_REASON_REQUIRED', 'اكتب سبب الرفض قبل المتابعة.');
      }

      await this.pharmacyOrders.rejectOrder(tx, pharmacyOrderId, order.version, { reason, note: input.note ?? null });

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'pharmacy-fulfillment.pharmacy-order.reject',
        resourceType: 'pharmacy_order',
        resourceId: pharmacyOrderId,
      });

      await this.outbox.emit(tx, 'PharmacyOrderRejected', {
        pharmacyOrderId,
        patientId: order.patient_id,
        reason,
      });
      if (order.created_by_user_id) {
        await this.outbox.emit(tx, 'ProviderPharmacyOrderStatusChanged', {
          pharmacyOrderId,
          status: 'REJECTED',
          recipientUserId: order.created_by_user_id,
        });
      }

      return { pharmacyOrderId, status: 'REJECTED' as const };
    });
  }
}
