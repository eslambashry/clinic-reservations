import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { CancelAppointmentUseCase } from './cancel-appointment.use-case';
import { RescheduleAppointmentUseCase } from './reschedule-appointment.use-case';

/**
 * File 12 Part 49.8/49.9 — the DOCTOR arm of the two shared appointment
 * use-cases. The PATIENT arm keeps its own specs
 * (`cancel-appointment.use-case.spec.ts` / `reschedule-appointment.use-case.spec.ts`);
 * these assert only what the provider path adds or changes.
 */
describe('Doctor-initiated appointment actions', () => {
  const doctorActor = { sub: 'doctor-user-1', roleMembershipId: 'membership-1', roleCode: 'DOCTOR', contextType: 'DOCTOR', permissions: [] } as any;
  const appointment = {
    id: 'appointment-1',
    slot_id: 'old-slot',
    patient_id: 'patient-1',
    doctor_clinic_affiliation_id: 'aff-1',
    status: 'CONFIRMED',
    visit_status: 'WAITING',
    version: 1,
    payment_intent_id: 'intent-1',
  };

  const doctorScope = { kind: 'DOCTOR', doctorId: 'doctor-1', affiliationIds: ['aff-1'] };
  const foreignScope = { kind: 'DOCTOR', doctorId: 'doctor-2', affiliationIds: ['aff-other'] };

  describe('cancel', () => {
    function setup(scope: unknown = doctorScope) {
      const tx = {} as any;
      const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
      const appointments = { findById: jest.fn().mockResolvedValue(appointment), cancel: jest.fn().mockResolvedValue(true) };
      const slots = { releaseBooked: jest.fn() };
      const refund = { execute: jest.fn().mockResolvedValue({ refundAmount: '12.00' }) };
      const audit = { record: jest.fn() };
      const outbox = { emit: jest.fn() };
      const appointmentScope = { execute: jest.fn().mockResolvedValue(scope) };
      const affiliationBilling = {
        execute: jest.fn().mockResolvedValue({
          consultFee: '200.00',
          currency: 'EGP',
          doctorId: 'doctor-1',
          doctorUserId: 'doctor-user-1',
          clinicBranchId: 'branch-1',
        }),
      };
      const assistantUserIds = { execute: jest.fn().mockResolvedValue([]) };
      const useCase = new CancelAppointmentUseCase(
        prisma as any,
        appointments as any,
        slots as any,
        refund as any,
        audit as any,
        outbox as any,
        appointmentScope as any,
        affiliationBilling as any,
        assistantUserIds as any,
      );
      return { tx, appointments, slots, refund, audit, outbox, affiliationBilling, assistantUserIds, useCase };
    }

    it("404s an appointment outside the doctor's own affiliations", async () => {
      const { useCase } = setup(foreignScope);

      await expect(useCase.execute('appointment-1', { reason: 'PROVIDER_REQUEST' }, doctorActor)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('422s when a doctor sends a non-PROVIDER_REQUEST reason, before touching any row', async () => {
      const { appointments, useCase } = setup();

      await expect(useCase.execute('appointment-1', { reason: 'PATIENT_REQUEST' }, doctorActor)).rejects.toMatchObject({
        code: 'CANCELLATION_REASON_NOT_PERMITTED',
        httpStatus: 422,
      });
      expect(appointments.findById).not.toHaveBeenCalled();
    });

    it('releases the slot, refunds in full with no fee, audits and emits — all in one transaction', async () => {
      const { tx, appointments, slots, refund, audit, outbox, affiliationBilling, assistantUserIds, useCase } = setup();

      const result = await useCase.execute('appointment-1', { reason: 'PROVIDER_REQUEST', note: 'Doctor unavailable' }, doctorActor);

      // No start-time cutoff for the doctor (PM-APPT-01 is patient-only).
      expect(appointments.cancel).toHaveBeenCalledWith(tx, 'appointment-1', 1, 'doctor-user-1', 'PROVIDER_REQUEST: Doctor unavailable', undefined);
      expect(slots.releaseBooked).toHaveBeenCalledWith(tx, 'old-slot');
      expect(refund.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', reason: 'DOCTOR_CANCELLED' });
      expect(audit.record).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'scheduling_appointments.appointment.cancel', reasonCode: 'PROVIDER_REQUEST' }));
      expect(outbox.emit).toHaveBeenCalledWith(
        tx,
        'AppointmentCancelled',
        expect.objectContaining({ patientId: 'patient-1', cancelledBy: 'DOCTOR', reason: 'PROVIDER_REQUEST' }),
      );
      expect(result).toEqual({ status: 'CANCELLED', refundAmount: 12, feeApplied: 0 });
      // The doctor is the one who cancelled — no self-notification, and no
      // need to even look up their user id.
      expect(affiliationBilling.execute).not.toHaveBeenCalled();
      expect(assistantUserIds.execute).not.toHaveBeenCalled();
      expect(outbox.emit).not.toHaveBeenCalledWith(tx, 'AppointmentCancelledForDoctor', expect.anything());
      expect(outbox.emit).not.toHaveBeenCalledWith(tx, 'AppointmentCancelledForAssistant', expect.anything());
    });

    it('409s instead of double-cancelling when the version guard loses a race', async () => {
      const { appointments, refund, outbox, useCase } = setup();
      appointments.cancel.mockResolvedValue(false);

      await expect(useCase.execute('appointment-1', { reason: 'PROVIDER_REQUEST' }, doctorActor)).rejects.toMatchObject({
        code: 'APPOINTMENT_STATE_CHANGED',
        httpStatus: 409,
      });
      expect(refund.execute).not.toHaveBeenCalled();
      expect(outbox.emit).not.toHaveBeenCalled();
    });
  });

  describe('reschedule', () => {
    const newSlot = { id: 'new-slot', doctor_clinic_affiliation_id: 'aff-1', status: 'OPEN', visit_number: 9 };

    function setup(scope: unknown = doctorScope) {
      const tx = {} as any;
      const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
      const appointments = {
        findById: jest.fn().mockResolvedValue(appointment),
        markRescheduled: jest.fn().mockResolvedValue(true),
        create: jest.fn().mockResolvedValue({ id: 'appointment-2' }),
      };
      const slots = {
        findById: jest.fn().mockResolvedValue(newSlot),
        releaseBooked: jest.fn(),
        markHeld: jest.fn().mockResolvedValue(true),
        markBooked: jest.fn().mockResolvedValue(true),
      };
      const holds = { create: jest.fn().mockResolvedValue({ id: 'hold-1', version: 1 }), markConverted: jest.fn() };
      const audit = { record: jest.fn() };
      const outbox = { emit: jest.fn() };
      const appointmentScope = { execute: jest.fn().mockResolvedValue(scope) };
      const useCase = new RescheduleAppointmentUseCase(
        prisma as any,
        appointments as any,
        slots as any,
        holds as any,
        audit as any,
        outbox as any,
        appointmentScope as any,
        { execute: jest.fn().mockResolvedValue({ doctorUserId: 'doctor-user-1', clinicBranchId: 'branch-1' }) } as any,
        { execute: jest.fn().mockResolvedValue([]) } as any,
      );
      return { tx, appointments, slots, holds, audit, outbox, useCase };
    }

    it("404s an appointment outside the doctor's own affiliations", async () => {
      const { useCase } = setup(foreignScope);

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('404s a slot belonging to a different affiliation — a doctor cannot move a patient onto another calendar', async () => {
      const { slots, useCase } = setup();
      slots.findById.mockResolvedValue({ ...newSlot, doctor_clinic_affiliation_id: 'aff-other' });

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('completes the move in one transaction and returns the new CONFIRMED appointment', async () => {
      const { tx, slots, holds, useCase } = setup();

      const result = await useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor);

      // The full hold spine still runs, in order — nothing is skipped.
      expect(slots.markHeld).toHaveBeenCalledWith(tx, 'new-slot');
      expect(holds.markConverted).toHaveBeenCalledWith(tx, 'hold-1', 1, expect.any(Date));
      expect(slots.markBooked).toHaveBeenCalledWith(tx, 'new-slot');
      expect(slots.releaseBooked).toHaveBeenCalledWith(tx, 'old-slot');
      expect(result).toEqual({
        status: 'CONFIRMED',
        appointmentId: 'appointment-2',
        slotId: 'new-slot',
        visitNumber: 9,
        previousAppointmentId: 'appointment-1',
      });
    });

    it('keeps the hold owned by the patient and carries the payment intent onto the new row', async () => {
      const { tx, appointments, holds, useCase } = setup();

      await useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor);

      expect(holds.create).toHaveBeenCalledWith(tx, expect.objectContaining({ patientId: 'patient-1', rescheduledFromAppointmentId: 'appointment-1' }));
      expect(appointments.create).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          patientId: 'patient-1',
          doctorClinicAffiliationId: 'aff-1',
          rescheduledFromAppointmentId: 'appointment-1',
          paymentIntentId: 'intent-1',
        }),
      );
    });

    it('emits AppointmentRescheduledByProvider, not the patient-path AppointmentHeld', async () => {
      const { tx, outbox, useCase } = setup();

      await useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor);

      const events = outbox.emit.mock.calls.map((call: unknown[]) => call[1]);
      expect(events).toContain('AppointmentRescheduledByProvider');
      expect(events).not.toContain('AppointmentHeld');
      expect(outbox.emit).toHaveBeenCalledWith(
        tx,
        'AppointmentRescheduledByProvider',
        expect.objectContaining({ appointmentId: 'appointment-2', previousAppointmentId: 'appointment-1', patientId: 'patient-1' }),
      );
    });

    it('409s and creates nothing when the new slot is claimed between markHeld and markBooked', async () => {
      const { appointments, slots, useCase } = setup();
      slots.markBooked.mockResolvedValue(false);

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, doctorActor)).rejects.toMatchObject({
        code: 'SLOT_ALREADY_BOOKED',
        httpStatus: 409,
      });
      expect(appointments.create).not.toHaveBeenCalled();
    });
  });

  describe('approved V1 rules for providers (PM-APPT-01/02/05)', () => {
    afterEach(() => jest.useRealTimers());
    const assistantScope = { kind: 'CLINIC_STAFF', doctorId: 'doctor-1', affiliationIds: ['aff-1'] };
    const assistantActor = { ...doctorActor, sub: 'assistant-user-1', roleCode: 'CLINIC_STAFF', contextType: 'CLINIC_STAFF' };
    const newSlot = { id: 'new-slot', doctor_clinic_affiliation_id: 'aff-1', status: 'OPEN', visit_number: 9 };

    function rescheduleUseCase(scope: unknown, row: unknown = appointment) {
      const appointments = {
        findById: jest.fn().mockResolvedValue(row),
        markRescheduled: jest.fn().mockResolvedValue(true),
        create: jest.fn().mockResolvedValue({ id: 'appointment-2' }),
      };
      const slots = {
        findById: jest.fn().mockResolvedValue(newSlot),
        releaseBooked: jest.fn(),
        markHeld: jest.fn().mockResolvedValue(true),
        markBooked: jest.fn().mockResolvedValue(true),
      };
      const audit = { record: jest.fn() };
      const outbox = { emit: jest.fn() };
      const useCase = new RescheduleAppointmentUseCase(
        { $transaction: jest.fn((fn: any) => fn({})) } as any,
        appointments as any,
        slots as any,
        { create: jest.fn().mockResolvedValue({ id: 'hold-1', version: 1 }), markConverted: jest.fn() } as any,
        audit as any,
        outbox as any,
        { execute: jest.fn().mockResolvedValue(scope) } as any,
        { execute: jest.fn().mockResolvedValue({ doctorUserId: 'doctor-user-1', clinicBranchId: 'branch-1' }) } as any,
        { execute: jest.fn().mockResolvedValue([]) } as any,
      );
      return { appointments, slots, audit, outbox, useCase };
    }

    it('lets an assistant reschedule within their branch scope, with no patient start-time cutoff', async () => {
      const { appointments, slots, useCase } = rescheduleUseCase(assistantScope);

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, assistantActor)).resolves.toMatchObject({ status: 'CONFIRMED' });
      expect(appointments.markRescheduled).toHaveBeenCalledWith(expect.anything(), 'appointment-1', 1, undefined);
      // The current slot is never read for a provider: no cutoff applies.
      expect(slots.findById).toHaveBeenCalledTimes(1);
      expect(slots.findById).toHaveBeenCalledWith(expect.anything(), 'new-slot');
    });

    it.each([
      ['assistant', assistantScope, assistantActor, ['AppointmentRescheduledByProvider', 'AppointmentRescheduledForPatient', 'AppointmentRescheduledByStaffForDoctor']],
      ['doctor', doctorScope, doctorActor, ['AppointmentRescheduledByProvider', 'AppointmentRescheduledForPatient']],
    ])('tells the patient when the %s moved the appointment (File 12 Part 60)', async (_who, scope, who, expected) => {
      const { audit, outbox, useCase } = rescheduleUseCase(scope);

      await useCase.execute('appointment-1', { newSlotId: 'new-slot' }, who);

      expect(outbox.emit.mock.calls.map((call: unknown[]) => call[1])).toEqual(expected);
      expect(outbox.emit).toHaveBeenCalledWith(expect.anything(), 'AppointmentRescheduledForPatient', {
        appointmentId: 'appointment-2',
        patientId: 'patient-1',
        // The number of the new time, not the one the patient had.
        visitNumber: 9,
      });
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'scheduling_appointments.appointment.reschedule_by_provider' }));
    });

    it("404s an assistant's reschedule of an appointment outside their assigned branches", async () => {
      const { appointments, useCase } = rescheduleUseCase({ ...assistantScope, affiliationIds: ['aff-other'] });

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, assistantActor)).rejects.toBeInstanceOf(NotFoundError);
      expect(appointments.markRescheduled).not.toHaveBeenCalled();
    });

    it.each([
      ['assistant', assistantScope, assistantActor],
      ['doctor', doctorScope, doctorActor],
    ])('422s a %s reschedule once the patient left the room (APPOINTMENT_VISIT_IN_PROGRESS)', async (_who, scope, who) => {
      const { appointments, useCase } = rescheduleUseCase(scope, { ...appointment, visit_status: 'LEFT' });

      await expect(useCase.execute('appointment-1', { newSlotId: 'new-slot' }, who)).rejects.toMatchObject({ code: 'APPOINTMENT_VISIT_IN_PROGRESS' });
      expect(appointments.markRescheduled).not.toHaveBeenCalled();
    });
  });
});
