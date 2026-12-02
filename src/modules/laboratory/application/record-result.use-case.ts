import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../audit/application/audit.service';
import { GetActiveRoleMembershipUseCase } from '../../identity-auth/application/get-active-role-membership.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { MEDIA_STORAGE, MediaStoragePort, UploadedMediaFile } from '../../../shared/kernel/storage/media-storage.port';
import { assertStatusIn } from '../domain/lab-order.rules';
import { encodeCustodyAction } from '../domain/custody-action.util';
import { LabOrderItemRepository } from '../infrastructure/lab-order-item.repository';
import { LabOrderRepository } from '../infrastructure/lab-order.repository';
import { LabResultRepository } from '../infrastructure/lab-result.repository';

export interface RecordResultInput {
  /** Omitted for a freeform order (no registered `LabOrderItem`) — File 12 Part 50. */
  itemId?: string;
  /** Defaults to a generated name (`defaultFileLabel`) when omitted. */
  fileLabel?: string;
  /** Defaults to the actual uploaded file size when omitted. */
  sizeKb?: number;
  /** The uploaded result file(s) — same ImageKit-backed private storage as prescription uploads. */
  files: UploadedMediaFile[];
}

export interface RecordResultResult {
  labOrderId: string;
  status: string;
}

/**
 * `POST /lab-orders/{orderId}/results`, `LAB_STAFF` only. Two shapes (File
 * 12 Part 50): an order with historical `LabOrderItem` rows records one result per item
 * and flips to `RESULTS_READY` once every item is `RECORDED` (DEC-006,
 * mirrors the mock's `recordResult` exactly); a freeform order (patient
 * uploaded an image without item rows — that image is what
 * told the lab which analysis to run, it was never a drug-style
 * prescription needing item-by-item transcription) has no items at all, so
 * the first result recorded against it flips the order straight to
 * `RESULTS_READY` — there is no per-item completeness to track.
 *
 * Emits `LabResultReady` (File 11 Part 19's event-tier table:
 * INFORMATIONAL, escalated by a consumer once a result is later flagged
 * critical — `SetCriticalFlagUseCase`) at both `IN_ANALYSIS→RESULTS_READY`
 * transitions below. File 12 Part 52 gap fix: this module previously
 * emitted zero events, despite File 11 already naming this one before Lab
 * was un-postponed (Part 47) — nobody wired it in when that happened.
 */
@Injectable()
export class RecordResultUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(LabOrderRepository) private readonly labOrders: LabOrderRepository,
    @Inject(LabOrderItemRepository) private readonly labOrderItems: LabOrderItemRepository,
    @Inject(LabResultRepository) private readonly labResults: LabResultRepository,
    @Inject(GetActiveRoleMembershipUseCase) private readonly getActiveRoleMembership: GetActiveRoleMembershipUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MEDIA_STORAGE) private readonly mediaStorage: MediaStoragePort,
  ) {}

  async execute(labOrderId: string, input: RecordResultInput, actor: AccessTokenPayload): Promise<RecordResultResult> {
    const membership = await this.getActiveRoleMembership.execute(actor.sub, 'LAB_STAFF');
    if (!membership || !membership.contextId) {
      throw new ForbiddenError('FORBIDDEN', 'هذا الحساب غير مرتبط بفرع معمل نشِط.');
    }

    // Authorize before sending sensitive bytes off-process. Re-check in
    // the write transaction because order state may change during upload.
    const branchId = membership.contextId;
    await this.requireRecordableOrder(this.prisma, labOrderId, branchId);
    const uploaded = await Promise.all(
      input.files.map((file) => this.mediaStorage.upload(file, { folder: `lab-results/${labOrderId}`, isPrivate: true })),
    );
    const fileUrls = uploaded.map((stored) => stored.url);

    return this.prisma.$transaction(async (tx) => {
      const order = await this.requireRecordableOrder(tx, labOrderId, branchId);

      if (!input.itemId) {
        return this.recordFreeformResult(tx, order, input, fileUrls, actor);
      }

      const item = await this.labOrderItems.findById(tx, input.itemId);
      if (!item || item.lab_order_id !== labOrderId) {
        throw new NotFoundError('LabOrderItem', input.itemId);
      }
      if (item.result_state === 'RECORDED') {
        throw new ConflictError('LAB_ORDER_ITEM_RESULT_ALREADY_RECORDED', 'تم تسجيل نتيجة لهذا التحليل بالفعل.');
      }

      // `item_id` is unique per result document — only the first file
      // attaches to this item's row; any additional files still belong to
      // this order and are recorded as extra freeform (`item_id: null`)
      // documents rather than silently dropped.
      const [firstFileUrl, ...restFileUrls] = fileUrls;
      const fileLabel = input.fileLabel?.trim() || this.defaultFileLabel(labOrderId);
      await this.labResults.create(tx, {
        labOrderId,
        itemId: item.id,
        fileLabel,
        fileUrl: firstFileUrl,
        sizeKb: this.sizeKbFor(input, 0),
        uploadedBy: actor.sub,
      });
      for (const [offset, fileUrl] of restFileUrls.entries()) {
        await this.labResults.create(tx, {
          labOrderId,
          fileLabel: this.defaultFileLabel(labOrderId),
          fileUrl,
          sizeKb: this.sizeKbFor(input, offset + 1),
          uploadedBy: actor.sub,
        });
      }
      await this.labOrderItems.markRecorded(tx, item.id, item.version);

      const allItems = await this.labOrderItems.findByOrderId(tx, labOrderId);
      const allRecorded = allItems.every((i) => i.id === item.id || i.result_state === 'RECORDED');
      let status = order.status;
      if (allRecorded && order.status === 'IN_ANALYSIS') {
        await this.labOrders.setStatus(tx, labOrderId, order.version, 'RESULTS_READY');
        status = 'RESULTS_READY';
        await this.emitResultReady(tx, order);
      }

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: encodeCustodyAction('RESULT_RECORDED'),
        resourceType: 'lab_order',
        resourceId: labOrderId,
        reasonCode: item.test_name,
      });

      return { labOrderId, status };
    });
  }

  private async requireRecordableOrder(db: Prisma.TransactionClient, orderId: string, branchId: string) {
    const order = await this.labOrders.findById(db, orderId);
    if (!order || order.lab_branch_id !== branchId) {
      throw new NotFoundError('LabOrder', orderId);
    }
    assertStatusIn(order.status, ['IN_ANALYSIS', 'RESULTS_READY'], 'LAB_ORDER_NOT_IN_ANALYSIS', 'لا يمكن تسجيل النتيجة قبل بدء التحليل.');
    return order;
  }

  /** A referral order with no historical item rows receives order-level results. */
  private async recordFreeformResult(
    tx: Prisma.TransactionClient,
    order: { id: string; version: number; status: string; patient_id: string },
    input: RecordResultInput,
    fileUrls: string[],
    actor: AccessTokenPayload,
  ): Promise<RecordResultResult> {
    const existingItems = await this.labOrderItems.findByOrderId(tx, order.id);
    if (existingItems.length > 0) {
      throw new BusinessRuleError('LAB_ORDER_ITEM_ID_REQUIRED', 'هذا الطلب يحتوي على تحاليل مسجّلة — حدّد التحليل المطلوب تسجيل نتيجته.');
    }

    // No `item_id` to be unique against here (freeform), so every uploaded
    // file gets its own result document row rather than collapsing to one.
    const urls: (string | undefined)[] = fileUrls.length > 0 ? fileUrls : [undefined];
    const fileLabel = input.fileLabel?.trim() || this.defaultFileLabel(order.id);
    for (const [index, fileUrl] of urls.entries()) {
      await this.labResults.create(tx, {
        labOrderId: order.id,
        fileLabel,
        fileUrl,
        sizeKb: this.sizeKbFor(input, index),
        uploadedBy: actor.sub,
      });
    }

    let status = order.status;
    if (order.status === 'IN_ANALYSIS') {
      await this.labOrders.setStatus(tx, order.id, order.version, 'RESULTS_READY');
      status = 'RESULTS_READY';
      await this.emitResultReady(tx, order);
    }

    await this.audit.record(tx, {
      actorUserId: actor.sub,
      actorRoleMembershipId: actor.roleMembershipId,
      action: encodeCustodyAction('RESULT_RECORDED'),
      resourceType: 'lab_order',
      resourceId: order.id,
      reasonCode: fileLabel,
    });

    return { labOrderId: order.id, status };
  }

  private async emitResultReady(
    tx: Prisma.TransactionClient,
    order: { id: string; patient_id: string; doctor_id?: string | null; created_by_user_id?: string | null },
  ): Promise<void> {
    await this.outbox.emit(tx, 'LabResultReady', { labOrderId: order.id, patientId: order.patient_id });
    if (order.doctor_id) {
      await this.outbox.emit(tx, 'LabResultReadyForProvider', {
        labOrderId: order.id,
        recipientUserId: order.created_by_user_id ?? order.doctor_id,
      });
    }
  }

  private defaultFileLabel(labOrderId: string): string {
    return `RESULT_${labOrderId.slice(-6).toUpperCase()}.pdf`;
  }

  /** Prefers the actual uploaded file's real size over the caller-supplied `sizeKb` (which only ever applies to a single file, and files may not even have been provided in a legacy/metadata-only call). */
  private sizeKbFor(input: RecordResultInput, fileIndex: number): number {
    const file = input.files[fileIndex];
    if (file) {
      return Math.max(1, Math.round(file.sizeBytes / 1024));
    }
    return Math.max(1, Math.round(input.sizeKb ?? 1));
  }
}
