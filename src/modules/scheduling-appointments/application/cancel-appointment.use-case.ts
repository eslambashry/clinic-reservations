import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../../audit/application/audit.service';
import { GetAffiliationBillingInfoUseCase } from '../../provider-directory/application/get-affiliation-billing-info.use-case';
import { ListAssistantUserIdsForBranchUseCase } from '../../provider-directory/application/list-assistant-user-ids-for-branch.use-case';
import { RequestServiceFeeRefundUseCase } from '../../payments/application/request-service-fee-refund.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { isAppointmentInScope, ResolveAppointmentScopeUseCase } from './resolve-appointment-scope.use-case';
import { assertBookingChangeAllowed } from './booking-change.guard';
import { AppointmentRepository } from '../infrastructure/appointment.repository';
import { AppointmentSlotRepository } from '../infrastructure/appointment-slot.repository';

export interface CancelAppointmentInput {
  reason: 'PATIENT_REQUEST' | 'PROVIDER_REQUEST' | 'OTHER';
  note?: string;
}

export interface CancelAppointmentResult {
  status: 'CANCELLED';
  refundAmount: number;
  feeApplied: number;
}

/**
 * File 10 §2.3 `POST /v1/appointments/{appointmentId}/cancel` (patient) and
 * `POST /v1/doctors/me/appointments/{appointmentId}/cancel` (provider) —
 * **one use-case, two routes**. File 12 Part 49.8 un-defers the provider
 * half of Part 35.8 by making ownership pluggable
 * (`ResolveAppointmentScopeUseCase`) instead of hard-coding
 * `patient_id === actor.sub`; every other rule below — cancellable-status
 * check, version-guarded transition, slot release, refund policy, audit,
 * outbox — is shared verbatim by both callers rather than reimplemented for
 * the provider path. CLINIC_STAFF may not cancel at all (PM-APPT-05).
 *
 * Only a `CONFIRMED` appointment whose patient is still `WAITING` is
 * cancellable (PM-APPT-02), and a patient may only cancel before the slot
 * starts (PM-APPT-01); see `assertBookingChangeAllowed`.
 *
 * `refundAmount` (File 12 Part 59): the whole service fee when the doctor
 * cancels, `0` when the patient does. The refund is only requested here; the
 * worker sends it back to the card / e-wallet that paid. `feeApplied` is
 * always `0` and stays for client compatibility.
 */
@Injectable()
export class CancelAppointmentUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AppointmentRepository) private readonly appointments: AppointmentRepository,
    @Inject(AppointmentSlotRepository) private readonly slots: AppointmentSlotRepository,
    @Inject(RequestServiceFeeRefundUseCase) private readonly requestRefund: RequestServiceFeeRefundUseCase,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ResolveAppointmentScopeUseCase) private readonly appointmentScope: ResolveAppointmentScopeUseCase,
    @Inject(GetAffiliationBillingInfoUseCase) private readonly affiliationBilling: GetAffiliationBillingInfoUseCase,
    @Inject(ListAssistantUserIdsForBranchUseCase) private readonly assistantUserIds: ListAssistantUserIdsForBranchUseCase,
  ) {}

  async execute(appointmentId: string, input: CancelAppointmentInput, actor: AccessTokenPayload): Promise<CancelAppointmentResult> {
    // Resolved before the transaction opens: it is an authorization lookup
    // against tables this transaction never writes (File 12 Part 49.7).
    const scope = await this.appointmentScope.execute(actor);

    // PM-APPT-05: provider-side cancellation moves money (full refund), so in
    // V1 it is reserved to the doctor. An assistant may reschedule and run
    // the visit flow, but never cancel on their own.
    if (scope.kind === 'CLINIC_STAFF') {
      throw new ForbiddenError('ROLE_NOT_PERMITTED', 'إلغاء الموعد من جانب العيادة متاح للطبيب فقط.');
    }

    // File 12 Part 49.8: a provider-initiated cancellation must say so.
    // `reason` drives the refund policy (Part 36.8 — PROVIDER_REQUEST waives
    // the fee entirely), so letting a doctor send PATIENT_REQUEST would
    // charge the patient a cancellation fee for the clinic's own decision.
    // Rejected explicitly rather than silently rewritten, so a mis-sending
    // client is fixed rather than masked.
    if (scope.kind !== 'PATIENT' && input.reason !== 'PROVIDER_REQUEST') {
      throw new BusinessRuleError(
        'CANCELLATION_REASON_NOT_PERMITTED',
        'الإلغاء من جانب مقدّم الخدمة يجب أن يكون بسبب «طلب مقدّم الخدمة».',
        { reason: input.reason },
      );
    }

    // Explicit timeout (Prisma's default is 5000ms) — same reasoning as
    // ConfirmAppointmentUseCase: this transaction now also runs the refund
    // use-case's several sequential writes when a payment was captured.
    return this.prisma.$transaction(async (tx) => {
      const appointment = await this.appointments.findById(tx, appointmentId);
      if (!appointment || !isAppointmentInScope(appointment, scope)) {
        throw new NotFoundError('Appointment', appointmentId);
      }
      if (appointment.status !== 'CONFIRMED') {
        throw new BusinessRuleError('APPOINTMENT_NOT_CANCELLABLE', 'لا يمكن إلغاء هذا الموعد إلا وهو مؤكّد.', {
          status: appointment.status,
        });
      }

      const startsAfter = await assertBookingChangeAllowed(tx, this.slots, appointment, scope);

      const cancelledReason = input.note ? `${input.reason}: ${input.note}` : input.reason;
      const cancelled = await this.appointments.cancel(tx, appointment.id, appointment.version, actor.sub, cancelledReason, startsAfter);
      if (!cancelled) {
        throw new ConflictError('APPOINTMENT_STATE_CHANGED', 'تم تعديل هذا الموعد من جهة أخرى. حدّث الصفحة ثم أعد المحاولة.', { appointmentId });
      }

      await this.slots.releaseBooked(tx, appointment.slot_id);

      // File 12 Part 59: a doctor's cancellation gives the patient their whole
      // service fee back; a patient's own cancellation does not.
      let refundAmount = 0;
      if (scope.kind === 'DOCTOR' && appointment.payment_intent_id) {
        const refund = await this.requestRefund.execute(tx, { paymentIntentId: appointment.payment_intent_id, reason: 'DOCTOR_CANCELLED' });
        refundAmount = Number(refund.refundAmount);
      }
      const feeApplied = 0;

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'scheduling_appointments.appointment.cancel',
        resourceType: 'appointment',
        resourceId: appointment.id,
        reasonCode: input.reason,
      });

      const cancelledBy = scope.kind === 'PATIENT' ? 'PATIENT' : scope.kind;

      await this.outbox.emit(tx, 'AppointmentCancelled', {
        appointmentId: appointment.id,
        slotId: appointment.slot_id,
        // The appointment's own patient, not the actor — a doctor-initiated
        // cancellation still concerns the patient, and any consumer
        // (Notifications, Phase 8) needs to reach them, not the canceller.
        patientId: appointment.patient_id,
        reason: input.reason,
        cancelledBy,
      });

      // Only notify the doctor when they weren't the one who cancelled —
      // no one needs to be told about their own action. Assistants are
      // notified either way: this use-case's caller can never be an
      // assistant (rejected above, PM-APPT-05), so there is no "own action"
      // case to suppress for them.
      if (cancelledBy !== 'DOCTOR') {
        const billing = await this.affiliationBilling.execute(tx, appointment.doctor_clinic_affiliation_id);
        await this.outbox.emit(tx, 'AppointmentCancelledForDoctor', {
          appointmentId: appointment.id,
          doctorUserId: billing.doctorUserId,
        });

        const assistantIds = await this.assistantUserIds.execute(tx, billing.clinicBranchId);
        for (const assistantUserId of assistantIds) {
          await this.outbox.emit(tx, 'AppointmentCancelledForAssistant', {
            appointmentId: appointment.id,
            assistantUserId,
          });
        }
      }

      return { status: 'CANCELLED' as const, refundAmount, feeApplied };
    }, { timeout: 15000 });
  }
}
