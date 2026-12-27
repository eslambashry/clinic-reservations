import { Module } from '@nestjs/common';
import { AppointmentsController } from './api/appointments.controller';
import { DoctorAppointmentsController } from './api/doctor-appointments.controller';
import { DoctorScheduleTemplatesController } from './api/doctor-schedule-templates.controller';
import { DoctorSlotsController } from './api/doctor-slots.controller';
import { PaymentsWebhookController } from './api/payments-webhook.controller';
import { ScheduleTemplatesController } from './api/schedule-templates.controller';
import { CancelAppointmentUseCase } from './application/cancel-appointment.use-case';
import { ConfirmAppointmentUseCase } from './application/confirm-appointment.use-case';
import { CreateHoldUseCase } from './application/create-hold.use-case';
import { AssertPatientInDoctorScopeUseCase } from './application/assert-patient-in-doctor-scope.use-case';
import { GetBookedForNamesUseCase } from './application/get-booked-for-names.use-case';
import { GetPharmacyHandoverAppointmentUseCase } from './application/get-pharmacy-handover-appointment.use-case';
import { CreateClinicStaffAppointmentUseCase } from './application/create-clinic-staff-appointment.use-case';
import { CreateScheduleTemplateUseCase } from './application/create-schedule-template.use-case';
import { DeleteScheduleTemplateUseCase } from './application/delete-schedule-template.use-case';
import { ExpireHoldsUseCase } from './application/expire-holds.use-case';
import { ExpireWaitingVisitsUseCase } from './application/expire-waiting-visits.use-case';
import { GenerateSlotsUseCase } from './application/generate-slots.use-case';
import { GetAppointmentUseCase } from './application/get-appointment.use-case';
import { GetDoctorAppointmentUseCase } from './application/get-doctor-appointment.use-case';
import { GetHoldPaymentStatusUseCase } from './application/get-hold-payment-status.use-case';
import { GetDoctorSlotsUseCase } from './application/get-doctor-slots.use-case';
import { InitiateOnlineAppointmentPaymentUseCase } from './application/initiate-online-appointment-payment.use-case';
import { ListDoctorAppointmentsUseCase } from './application/list-doctor-appointments.use-case';
import { ListAppointmentsUseCase } from './application/list-appointments.use-case';
import { LookupPatientByPhoneUseCase } from './application/lookup-patient-by-phone.use-case';
import { ProcessPaymentWebhookUseCase } from './application/process-payment-webhook.use-case';
import { ListMyScheduleTemplatesUseCase } from './application/list-my-schedule-templates.use-case';
import { ListScheduleTemplatesUseCase } from './application/list-schedule-templates.use-case';
import { ManageMyScheduleTemplatesUseCase } from './application/manage-my-schedule-templates.use-case';
import { RescheduleAppointmentUseCase } from './application/reschedule-appointment.use-case';
import { ResolveAppointmentScopeUseCase } from './application/resolve-appointment-scope.use-case';
import { UpdateScheduleTemplateUseCase } from './application/update-schedule-template.use-case';
import { UpdateAppointmentVisitStatusUseCase } from './application/update-appointment-visit-status.use-case';
import { GetAppointmentForReviewUseCase } from './application/get-appointment-for-review.use-case';
import { AppointmentRepository } from './infrastructure/appointment.repository';
import { AppointmentHoldRepository } from './infrastructure/appointment-hold.repository';
import { AppointmentSlotRepository } from './infrastructure/appointment-slot.repository';
import { HoldExpiryJob } from './infrastructure/hold-expiry.job';
import { PaymobReconciliationJob } from './infrastructure/paymob-reconciliation.job';
import { StaleTopUpCleanupJob } from './infrastructure/stale-top-up-cleanup.job';
import { ReconcilePaymobPaymentsUseCase } from './application/reconcile-paymob-payments.use-case';
import { CleanupStaleWalletTopUpsUseCase } from './application/cleanup-stale-wallet-top-ups.use-case';
import { WaitingVisitExpiryJob } from './infrastructure/waiting-visit-expiry.job';
import { ScheduleTemplateRepository } from './infrastructure/schedule-template.repository';
import { SlotGenerationJob } from './infrastructure/slot-generation.job';
import { AuditModule } from '../audit/audit.module';
import { PaymentsModule } from '../payments/payments.module';
import { ResolveAppointmentPaymentAmountUseCase } from './application/resolve-appointment-payment-amount.use-case';
import { ProviderDirectoryModule } from '../provider-directory/provider-directory.module';
import { IdentityAuthModule } from '../identity-auth/identity-auth.module';

/**
 * File 11 Part 03: owns `schedule_templates`, `appointment_slots`,
 * `appointment_holds`, `appointments` (File 12 Part 35 — hold/confirm/
 * cancel/reschedule/`GET` are all implemented now). Imports
 * `ProviderDirectoryModule` for the three use-cases it exports (Part 33.3/
 * 36.3) and `PaymentsModule` for pay-at-clinic capture/refund (Part 36) —
 * never reaches into either module's repositories.
 */
@Module({
  imports: [AuditModule, ProviderDirectoryModule, PaymentsModule, IdentityAuthModule],
  controllers: [
    ScheduleTemplatesController,
    DoctorScheduleTemplatesController,
    DoctorSlotsController,
    AppointmentsController,
    DoctorAppointmentsController,
    PaymentsWebhookController,
  ],
  providers: [
    // infrastructure
    ScheduleTemplateRepository,
    AppointmentSlotRepository,
    AppointmentHoldRepository,
    AppointmentRepository,
    GetAppointmentForReviewUseCase,
    SlotGenerationJob,
    HoldExpiryJob,
    PaymobReconciliationJob,
    StaleTopUpCleanupJob,
    ReconcilePaymobPaymentsUseCase,
    CleanupStaleWalletTopUpsUseCase,
    WaitingVisitExpiryJob,
    // application
    CreateScheduleTemplateUseCase,
    UpdateScheduleTemplateUseCase,
    DeleteScheduleTemplateUseCase,
    ListScheduleTemplatesUseCase,
    ListMyScheduleTemplatesUseCase,
    ManageMyScheduleTemplatesUseCase,
    GenerateSlotsUseCase,
    GetDoctorSlotsUseCase,
    CreateHoldUseCase,
    CreateClinicStaffAppointmentUseCase,
    LookupPatientByPhoneUseCase,
    ConfirmAppointmentUseCase,
    CancelAppointmentUseCase,
    RescheduleAppointmentUseCase,
    ListAppointmentsUseCase,
    GetAppointmentUseCase,
    ResolveAppointmentScopeUseCase,
    ListDoctorAppointmentsUseCase,
    GetDoctorAppointmentUseCase,
    UpdateAppointmentVisitStatusUseCase,
    ExpireHoldsUseCase,
    ExpireWaitingVisitsUseCase,
    ResolveAppointmentPaymentAmountUseCase,
    InitiateOnlineAppointmentPaymentUseCase,
    GetHoldPaymentStatusUseCase,
    ProcessPaymentWebhookUseCase,
    AssertPatientInDoctorScopeUseCase,
    GetBookedForNamesUseCase,
    GetPharmacyHandoverAppointmentUseCase,
  ],
  // File 12 Part 51: `AssertPatientInDoctorScopeUseCase` is consumed by
  // `prescriptions`/`laboratory` for the provider clinical-requests
  // patient-relationship check, and `GetDoctorAppointmentUseCase` for
  // validating an optional `appointmentId` link belongs to the same doctor
  // scope and patient — never this module's `infrastructure/`.
  exports: [AssertPatientInDoctorScopeUseCase, GetDoctorAppointmentUseCase, GetPharmacyHandoverAppointmentUseCase, GetAppointmentForReviewUseCase, GetBookedForNamesUseCase],
})
export class SchedulingAppointmentsModule {}
