import { assertGuestVisitCompatible } from '../../../shared/core/auth/guest-visit-compatibility';
import { Inject, Injectable } from '@nestjs/common';
import { GetPrescriptionSummaryUseCase } from '../../prescriptions/application/get-prescription-summary.use-case';
import { GetActiveRoleMembershipUseCase } from '../../identity-auth/application/get-active-role-membership.use-case';
import { ResolveDoctorScopeUseCase } from '../../provider-directory/application/resolve-doctor-scope.use-case';
import { GetOrderPatientNamesUseCase } from '../../prescriptions/application/get-order-patient-names.use-case';
import { GetUserSummaryUseCase } from '../../identity-auth/application/get-user-summary.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { MEDIA_CONSTANTS } from '../../../shared/config/constants';
import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { MEDIA_STORAGE, MediaStoragePort } from '../../../shared/kernel/storage/media-storage.port';
import { GetCustodyEventsUseCase } from './get-custody-events.use-case';
import { buildLabOrderDetail, LabOrderDetail, NoteDetail } from './lab-order-detail.mapper';
import { LabOrderItemRepository } from '../infrastructure/lab-order-item.repository';
import { LabOrderNoteRepository } from '../infrastructure/lab-order-note.repository';
import { LabOrderRepository } from '../infrastructure/lab-order.repository';
import { LabResultRepository } from '../infrastructure/lab-result.repository';

export type { LabOrderDetail };

/**
 * `GET /lab-orders/{orderId}` — owning patient or the assigned lab branch
 * staff. No Admin bypass, mirrors `GetPharmacyOrderUseCase`'s own precedent.
 * `NotFoundError` for anyone not entitled (hides existence).
 */
@Injectable()
export class GetLabOrderUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(LabOrderRepository) private readonly labOrders: LabOrderRepository,
    @Inject(LabOrderItemRepository) private readonly labOrderItems: LabOrderItemRepository,
    @Inject(LabResultRepository) private readonly labResults: LabResultRepository,
    @Inject(LabOrderNoteRepository) private readonly labOrderNotes: LabOrderNoteRepository,
    @Inject(GetActiveRoleMembershipUseCase) private readonly getActiveRoleMembership: GetActiveRoleMembershipUseCase,
    @Inject(ResolveDoctorScopeUseCase) private readonly resolveDoctorScope: ResolveDoctorScopeUseCase,
    @Inject(GetUserSummaryUseCase) private readonly getUserSummary: GetUserSummaryUseCase,
    @Inject(GetPrescriptionSummaryUseCase) private readonly getPrescriptionSummary: GetPrescriptionSummaryUseCase,
    @Inject(GetCustodyEventsUseCase) private readonly getCustodyEvents: GetCustodyEventsUseCase,
    @Inject(MEDIA_STORAGE) private readonly mediaStorage: MediaStoragePort,
    @Inject(GetOrderPatientNamesUseCase) private readonly orderPatientNames: GetOrderPatientNamesUseCase,
  ) {}

  async execute(labOrderId: string, actor: AccessTokenPayload): Promise<LabOrderDetail> {
    const order = await this.labOrders.findById(this.prisma, labOrderId);
    if (!order) {
      throw new NotFoundError('LabOrder', labOrderId);
    }

    const isOwner = order.patient_id === actor.sub;
    let isAssignedStaff = false;
    let isOriginatingProvider = false;
    if (!isOwner && actor.contextType === 'LAB_STAFF') {
      const membership = await this.getActiveRoleMembership.execute(actor.sub, 'LAB_STAFF');
      isAssignedStaff = membership?.contextId !== null && membership?.contextId === order.lab_branch_id;
    }
    if (!isOwner && !isAssignedStaff && (actor.contextType === 'DOCTOR' || actor.contextType === 'CLINIC_STAFF')) {
      const scope = await this.resolveDoctorScope.execute(actor);
      isOriginatingProvider = order.doctor_id === scope.doctorUserId &&
        (actor.contextType === 'DOCTOR' || order.created_by_user_id === actor.sub);
    }
    if (!isOwner && !isAssignedStaff && !isOriginatingProvider) {
      throw new NotFoundError('LabOrder', labOrderId);
    }

    const [patient, prescription, items, results, notes, custodyByOrder, labNames, bookedForNames] = await Promise.all([
      this.getUserSummary.execute(this.prisma, order.patient_id),
      order.prescription_id ? this.getPrescriptionSummary.execute(this.prisma, order.prescription_id) : Promise.resolve(null),
      this.labOrderItems.findByOrderId(this.prisma, order.id),
      this.labResults.findByOrderId(this.prisma, order.id),
      this.labOrderNotes.findByOrderId(this.prisma, order.id),
      this.getCustodyEvents.executeForOrders(this.prisma, [order.id]),
      this.labOrders.findBrandNamesByBranchIds(this.prisma, [order.lab_branch_id]),
      this.orderPatientNames.execute(this.prisma, [order]),
    ]);
    await assertGuestVisitCompatible(this.prisma, actor, [prescription?.appointmentId, order.appointment_id], "LabOrder", labOrderId);
    if (!patient) {
      // FK-guaranteed to exist — a miss here means data corruption, not a legitimate 404.
      throw new NotFoundError('LabOrder', labOrderId);
    }

    const noteAuthorIds = [...new Set(notes.map((n) => n.author_id))];
    const authorSummaries = await Promise.all(noteAuthorIds.map((id) => this.getUserSummary.execute(this.prisma, id)));
    const authorNameById = new Map(
      authorSummaries.filter((s): s is NonNullable<typeof s> => s !== null).map((s) => [s.id, [s.firstName, s.lastName].filter(Boolean).join(' ') || 'موظف']),
    );
    const noteDetails: NoteDetail[] = notes.map((n) => ({
      id: n.id,
      at: n.created_at.toISOString(),
      author: authorNameById.get(n.author_id) ?? 'موظف',
      body: n.body,
    }));

    // `file_url` is stored unsigned (uploaded `isPrivate: true` — PHI, not a
    // public link) — sign fresh on every read, never persist the signed
    // form, same as `GetPrescriptionUseCase`.
    const signedResults = results.map((r) =>
      r.file_url ? { ...r, file_url: this.mediaStorage.getSignedUrl(r.file_url, MEDIA_CONSTANTS.SIGNED_URL_TTL_SECONDS) } : r,
    );

    return buildLabOrderDetail(order, patient, prescription, items, signedResults, custodyByOrder.get(order.id) ?? [], noteDetails, labNames.get(order.lab_branch_id) ?? null, bookedForNames.get(order.id) ?? null);
  }
}
