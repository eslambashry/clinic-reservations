import { Inject, Injectable } from '@nestjs/common';
import { requireGuestBookingEnabled } from '../../../shared/core/auth/guest-visit-compatibility';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../audit/application/audit.service';
import { GetAffiliationBillingInfoUseCase } from '../../provider-directory/application/get-affiliation-billing-info.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { BusinessRuleError, ConflictError, DomainError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { isBeforeAppointmentStart } from '../domain/visit-status.rules';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { NewBookedFor, toBookedForColumns } from '../domain/booked-for';
import { holdExpiresAt } from '../domain/appointment-lifecycle.rules';
import { AppointmentHoldRepository } from '../infrastructure/appointment-hold.repository';
import { AppointmentSlotRepository } from '../infrastructure/appointment-slot.repository';
// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
// import { ResolveAppointmentPaymentAmountUseCase } from './resolve-appointment-payment-amount.use-case';
import { ServiceFeeReader } from '../../../shared/kernel/policy-config/service-fee.reader';

export interface CreateHoldInput {
  doctorClinicAffiliationId: string;
  slotId: string;
  patientId: string;
  /** Set when the visit is for someone other than the account holder (File 12 Part 61). */
  bookedFor?: NewBookedFor;
}

export interface CreateHoldResult {
  holdId: string;
  slotId: string;
  expiresAt: Date;
  status: 'HELD';
  /** The doctor's consult fee for this slot — INFORMATIONAL ONLY, never charged in the app. */
  fullAmount: string;
  /** Flat service fee snapshotted on the hold — the only amount the patient pays. */
  serviceFee: string;
  currency: string;
  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // /** Smallest partial amount (MIN_APPOINTMENT_PAYMENT). */
  // minPaymentAmount: string | null;
}

/**
 * File 10 §2.3 `POST /v1/appointments/hold` / File 12 Part 35: single
 * transaction — verify the slot belongs to the given affiliation and is
 * `OPEN`, claim it (`OPEN→HELD`), insert the hold. Both the slot-side
 * conditional update and the DB partial unique index (Part 35.2/35.3) guard
 * against a double hold; this use-case reacts to whichever one loses.
 */
@Injectable()
export class CreateHoldUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AppointmentSlotRepository) private readonly slots: AppointmentSlotRepository,
    @Inject(AppointmentHoldRepository) private readonly holds: AppointmentHoldRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(GetAffiliationBillingInfoUseCase) private readonly affiliationBilling: GetAffiliationBillingInfoUseCase,
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
    // @Inject(ResolveAppointmentPaymentAmountUseCase) private readonly resolvePaymentAmount: ResolveAppointmentPaymentAmountUseCase,
    @Inject(ServiceFeeReader) private readonly serviceFeeReader: ServiceFeeReader,
  ) {}

  async execute(input: CreateHoldInput, actor: AccessTokenPayload): Promise<CreateHoldResult> {
    if (input.patientId !== actor.sub) {
      throw new ForbiddenError('RESOURCE_NOT_OWNED', 'لا يمكن الحجز إلا لحسابك الشخصي.');
    }

    if (input.bookedFor) requireGuestBookingEnabled();

    return this.prisma.$transaction(async (tx) => {
      const slot = await this.slots.findById(tx, input.slotId);
      if (!slot || slot.doctor_clinic_affiliation_id !== input.doctorClinicAffiliationId) {
        throw new NotFoundError('AppointmentSlot', input.slotId);
      }
      // LR-015: a slot that has already started is not bookable by a patient
      // (same `now < start_at` boundary as PM-APPT-01; no lead time added).
      if (!isBeforeAppointmentStart(slot.start_at, new Date())) {
        throw slotAlreadyStarted(slot.id);
      }

      // A paused affiliation takes no new bookings. Search/slot listing already
      // hide it, but a patient holding a stale slot list must be refused here too.
      // Confirm/cancel deliberately don't re-check: existing holds stay honoured.
      const billing = await this.affiliationBilling.execute(tx, slot.doctor_clinic_affiliation_id);
      if (billing.affiliationStatus === 'PAUSED') {
        throw new BusinessRuleError('AFFILIATION_PAUSED', 'الحجز غير متاح حاليًا لدى هذا الطبيب في هذا الفرع.');
      }

      const serviceFee = await this.serviceFeeReader.get(tx);

      const claimed = await this.slots.markHeld(tx, slot.id);
      if (!claimed) {
        throw new ConflictError('SLOT_ALREADY_BOOKED', 'لم يعد هذا الموعد متاحًا. اختر موعدًا آخر.', { slotId: slot.id });
      }

      const expiresAt = holdExpiresAt(new Date());
      const hold = await this.holds
        .create(tx, {
          slotId: slot.id,
          patientId: actor.sub,
          expiresAt,
          serviceFee: serviceFee.amount,
          ...(input.bookedFor && { bookedFor: toBookedForColumns(input.bookedFor) }),
        })
        .catch((error: unknown) => {
          throw translateCreateHoldError(error, slot.id);
        });

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'scheduling_appointments.appointment_hold.create',
        resourceType: 'appointment_hold',
        resourceId: hold.id,
      });

      await this.outbox.emit(tx, 'AppointmentHeld', {
        holdId: hold.id,
        slotId: slot.id,
        patientId: actor.sub,
        expiresAt: expiresAt.toISOString(),
      });

      // Informational only — confirm/payments re-read the fee and the
      // minimum and re-validate; the client can never supply either.
      const fullAmount = Number(billing.consultFee).toFixed(2);
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
      // const minPaymentAmount = await this.resolvePaymentAmount.findMinimum(tx, fullAmount);

      return {
        holdId: hold.id,
        slotId: slot.id,
        expiresAt,
        status: 'HELD' as const,
        fullAmount,
        serviceFee: serviceFee.amount,
        currency: serviceFee.currency,
        // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
        // minPaymentAmount,
      };
    });
  }
}

/**
 * File 10 §3.5.1: the partial unique index violation (P2002) is the documented `409 SLOT_ALREADY_HELD` path, not a 500.
 * Any other error gets a fixed, generic message — never the raw driver/DB error text, which can name tables/columns
 * and would otherwise reach the client verbatim through `DomainError.message` (`ErrorEnvelopeFilter` passes an
 * `AppError`'s own message straight through; it isn't reinterpreted the way an unrecognized exception is).
 */
export function translateCreateHoldError(error: unknown, slotId: string): Error {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return new ConflictError('SLOT_ALREADY_HELD', 'هذا الموعد محجوز مؤقتًا لمريض آخر. اختر موعدًا آخر.', { slotId });
  }
  return new DomainError(500, 'INTERNAL_ERROR', 'تعذّر إتمام الحجز المؤقت. أعد المحاولة.');
}

/** LR-015: shared by patient hold creation and the patient reschedule target. */
export function slotAlreadyStarted(slotId: string): BusinessRuleError {
  return new BusinessRuleError('SLOT_ALREADY_STARTED', 'هذا الموعد بدأ بالفعل. اختر موعدًا لاحقًا.', { slotId });
}
