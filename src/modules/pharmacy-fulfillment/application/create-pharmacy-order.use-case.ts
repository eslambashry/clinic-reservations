import { Inject, Injectable } from '@nestjs/common';
import { FulfillmentType, RoleContextType } from '@prisma/client';
import { ListStaffByContextUseCase } from '../../identity-auth/application/list-staff-by-context.use-case';
import { GetAcceptedPrescriptionForOrderUseCase } from '../../prescriptions/application/get-accepted-prescription-for-order.use-case';
import { GetPharmacyBranchUseCase } from '../../provider-directory/application/get-pharmacy-branch.use-case';
import { SearchPharmacyBranchesUseCase } from '../../provider-directory/application/search-pharmacy-branches.use-case';
import { ResolveDoctorScopeUseCase } from '../../provider-directory/application/resolve-doctor-scope.use-case';
import { AssertPatientInDoctorScopeUseCase } from '../../scheduling-appointments/application/assert-patient-in-doctor-scope.use-case';
import { GetPharmacyHandoverAppointmentUseCase } from '../../scheduling-appointments/application/get-pharmacy-handover-appointment.use-case';
import { AuditService } from '../../audit/application/audit.service';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { PHARMACY_CONSTANTS } from '../../../shared/config/constants';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { assertCanCreatePharmacyOrder, assertNoActiveOrderExists } from '../domain/pharmacy-order.rules';
import { PharmacyOrderBroadcastRepository } from '../infrastructure/pharmacy-order-broadcast.repository';
import { PharmacyOrderItemRepository } from '../infrastructure/pharmacy-order-item.repository';
import { PharmacyOrderRepository } from '../infrastructure/pharmacy-order.repository';

export interface CreatePharmacyOrderInput {
  prescriptionId: string;
  fulfillmentType: FulfillmentType;
  appointmentId?: string;
  lat?: number;
  lng?: number;
  pharmacyBranchId?: string;
}

export interface CreatePharmacyOrderResult {
  pharmacyOrderId: string;
  status: string;
  broadcastedBranchIds: string[];
}

export interface CreateProviderPharmacyOrderInput extends CreatePharmacyOrderInput {
  patientId: string;
}

/**
 * File 11 Part 14 (`[*] --> RECEIVED`) / File 12 Part 39: creates a
 * `PharmacyOrder` from an `ACCEPTED` prescription and broadcasts it to
 * pharmacy branches.
 *
 * File 12 Part 44: if the caller already picked a specific branch
 * (`pharmacyBranchId`), that branch alone is broadcast to —
 * `accept`/`decline`/`quote` work exactly the same as the many-branch case,
 * just with a single candidate. Otherwise the order falls back to
 * broadcasting to the nearest verified branches found from `lat`/`lng`.
 *
 * Both `GetPharmacyBranchUseCase`/`SearchPharmacyBranchesUseCase` run BEFORE
 * the `$transaction` opens — same reasoning `UploadPrescriptionUseCase`
 * already uses for its quality-check/OCR calls: neither repository
 * participates in the write transaction anyway, and failing fast avoids
 * opening a transaction that's doomed to roll back.
 *
 * Also emits one `NewPharmacyOrderForStaff` event per `PHARMACY_STAFF`
 * member at each broadcast branch (dashboard notification) — resolved via
 * `IdentityAuthModule`'s generic `ListStaffByContextUseCase`, same
 * one-event-per-recipient convention `ConfirmAppointmentUseCase` uses to
 * notify a branch's assistants.
 */
@Injectable()
export class CreatePharmacyOrderUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PharmacyOrderRepository) private readonly pharmacyOrders: PharmacyOrderRepository,
    @Inject(PharmacyOrderItemRepository) private readonly pharmacyOrderItems: PharmacyOrderItemRepository,
    @Inject(PharmacyOrderBroadcastRepository) private readonly broadcasts: PharmacyOrderBroadcastRepository,
    @Inject(GetAcceptedPrescriptionForOrderUseCase) private readonly getAcceptedPrescription: GetAcceptedPrescriptionForOrderUseCase,
    @Inject(SearchPharmacyBranchesUseCase) private readonly searchPharmacyBranches: SearchPharmacyBranchesUseCase,
    @Inject(GetPharmacyBranchUseCase) private readonly getPharmacyBranch: GetPharmacyBranchUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ListStaffByContextUseCase) private readonly listStaffByContext: ListStaffByContextUseCase,
    @Inject(ResolveDoctorScopeUseCase) private readonly resolveDoctorScope: ResolveDoctorScopeUseCase,
    @Inject(AssertPatientInDoctorScopeUseCase) private readonly assertPatientInScope: AssertPatientInDoctorScopeUseCase,
    @Inject(GetPharmacyHandoverAppointmentUseCase) private readonly getHandoverAppointment: GetPharmacyHandoverAppointmentUseCase,
  ) {}

  async execute(input: CreatePharmacyOrderInput, actor: AccessTokenPayload): Promise<CreatePharmacyOrderResult> {
    return this.create(input, actor, actor.sub);
  }

  async executeForProvider(input: CreateProviderPharmacyOrderInput, actor: AccessTokenPayload): Promise<CreatePharmacyOrderResult> {
    if (actor.contextType !== RoleContextType.DOCTOR && actor.contextType !== RoleContextType.CLINIC_STAFF) {
      throw new ForbiddenError();
    }
    if (actor.contextType === RoleContextType.CLINIC_STAFF && !actor.permissions.includes('pharmacy-orders:create:assistant')) {
      throw new ForbiddenError('ROLE_NOT_PERMITTED', 'ليس لديك صلاحية إرسال روشتة معتمدة إلى الصيدلية.');
    }
    const scope = await this.resolveDoctorScope.execute(actor);
    await this.assertPatientInScope.execute(input.patientId, scope.affiliationIds);
    return this.create(input, actor, input.patientId, scope.doctorUserId, scope.affiliationIds);
  }

  private async create(
    input: CreatePharmacyOrderInput,
    actor: AccessTokenPayload,
    patientId: string,
    providerDoctorUserId?: string,
    providerAffiliationIds?: string[],
  ): Promise<CreatePharmacyOrderResult> {
    if (input.fulfillmentType === 'CLINIC_HANDOVER') {
      if (!input.appointmentId) {
        throw new BusinessRuleError('PHARMACY_HANDOVER_APPOINTMENT_REQUIRED', 'اختر موعد العيادة المرتبط بطلب الدواء.');
      }
    } else if (input.appointmentId) {
      throw new BusinessRuleError('PHARMACY_HANDOVER_APPOINTMENT_UNEXPECTED', 'اربط الموعد فقط عند اختيار التسليم إلى العيادة.');
    }

    let branchIds: string[];
    if (input.pharmacyBranchId) {
      branchIds = [await this.resolveChosenBranch(input.pharmacyBranchId, input.fulfillmentType)];
    } else {
      if (input.lat === undefined || input.lng === undefined) {
        throw new BusinessRuleError(
          'PHARMACY_ORDER_LOCATION_REQUIRED',
          'حدّد موقعك أو اختر فرع صيدلية لإتمام الطلب.',
        );
      }
      branchIds = await this.findNearestBranches(input.lat, input.lng, input.fulfillmentType);
    }

    return this.prisma.$transaction(async (tx) => {
      let handoverClinicBranchId: string | undefined;
      if (input.appointmentId) {
        // Read through scheduling's exported application service inside the
        // order transaction; neither pharmacy nor notifications joins its tables.
        const appointment = await this.getHandoverAppointment.execute(tx, input.appointmentId, patientId);
        if (providerAffiliationIds && !providerAffiliationIds.includes(appointment.doctorClinicAffiliationId)) {
          throw new NotFoundError('Appointment', input.appointmentId);
        }
        if (!['CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED'].includes(appointment.status)) {
          throw new BusinessRuleError('PHARMACY_HANDOVER_APPOINTMENT_INACTIVE', 'الموعد المختار غير صالح لتسليم الدواء إلى العيادة.');
        }
        handoverClinicBranchId = appointment.clinicBranchId;
      }
      const prescription = providerDoctorUserId
        ? await this.getAcceptedPrescription.executeForProvider(tx, input.prescriptionId, patientId, providerDoctorUserId, actor)
        : await this.getAcceptedPrescription.execute(tx, input.prescriptionId, patientId);
      // The prescription service holds the shared row lock until this transaction commits.
      // Checking all active rows after authorization also avoids revealing another patient's order.
      const activeOrder = await this.pharmacyOrders.findActiveByPrescriptionId(tx, input.prescriptionId);
      assertNoActiveOrderExists(activeOrder);
      assertCanCreatePharmacyOrder(prescription.items, prescription.imageCount);

      const order = await this.pharmacyOrders.create(tx, {
        prescriptionId: input.prescriptionId,
        patientId,
        fulfillmentType: input.fulfillmentType,
        appointmentId: input.appointmentId,
        handoverClinicBranchId,
        createdByUserId: providerDoctorUserId ? actor.sub : undefined,
        createdByRole: providerDoctorUserId ? actor.contextType : undefined,
      });

      await this.pharmacyOrderItems.createMany(
        tx,
        order.id,
        prescription.items.map((item) => ({ prescriptionItemId: item.id, quantity: item.quantity })),
      );
      await this.broadcasts.createMany(tx, order.id, branchIds);

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'pharmacy-fulfillment.pharmacy-order.create',
        resourceType: 'pharmacy_order',
        resourceId: order.id,
        subjectPatientId: patientId,
      });

      await this.outbox.emit(tx, 'PharmacyOrderCreated', {
        pharmacyOrderId: order.id,
        prescriptionId: input.prescriptionId,
        patientId,
        broadcastBranchIds: branchIds,
      });
      // "Prescription received" goes out only now, once the patient finished
      // all 3 steps (upload -> choose pharmacy -> delivery), not at upload.
      await this.outbox.emit(tx, 'PrescriptionUploaded', {
        prescriptionId: input.prescriptionId,
        patientId,
      });
      if (providerDoctorUserId) {
        await this.outbox.emit(tx, 'ProviderPharmacyOrderCreated', {
          pharmacyOrderId: order.id,
          prescriptionId: input.prescriptionId,
          patientId,
        });
      }

      // One event per PHARMACY_STAFF member at each broadcast branch — same
      // one-event-per-recipient fan-out `ConfirmAppointmentUseCase` uses for
      // assistants, so the dispatch pipeline needs no multi-recipient support.
      for (const branchId of branchIds) {
        const pharmacyStaff = await this.listStaffByContext.execute({
          roleCode: 'PHARMACY_STAFF',
          contextType: RoleContextType.PHARMACY_STAFF,
          contextId: branchId,
        });
        for (const staff of pharmacyStaff) {
          await this.outbox.emit(tx, 'NewPharmacyOrderForStaff', {
            pharmacyOrderId: order.id,
            pharmacyStaffUserId: staff.userId,
          });
        }
      }

      return { pharmacyOrderId: order.id, status: order.status, broadcastedBranchIds: branchIds };
    });
  }

  /** Validates the caller's chosen branch (exists, VERIFIED, delivery-capable if needed) and returns its id alone as the broadcast set. */
  private async resolveChosenBranch(branchId: string, fulfillmentType: FulfillmentType): Promise<string> {
    const branch = await this.getPharmacyBranch.execute(branchId, undefined);
    if (fulfillmentType !== 'PICKUP' && !branch.delivery_capable) {
      throw new BusinessRuleError('PHARMACY_BRANCH_NOT_DELIVERY_CAPABLE', 'فرع الصيدلية المختار لا يوفّر خدمة التوصيل.');
    }
    return branch.id;
  }

  private async findNearestBranches(lat: number, lng: number, fulfillmentType: FulfillmentType): Promise<string[]> {
    const branchResults = await this.searchPharmacyBranches.execute({
      lat,
      lng,
      radiusKm: PHARMACY_CONSTANTS.BROADCAST_RADIUS_KM,
      deliveryCapable: fulfillmentType !== 'PICKUP' ? true : undefined,
      limit: PHARMACY_CONSTANTS.BROADCAST_FANOUT_COUNT,
    });
    if (branchResults.items.length === 0) {
      throw new BusinessRuleError('NO_PHARMACY_BRANCHES_AVAILABLE', 'لا توجد فروع صيدليات موثّقة قريبة من الموقع المحدّد.');
    }
    return branchResults.items.map((branch) => branch.branchId);
  }
}
