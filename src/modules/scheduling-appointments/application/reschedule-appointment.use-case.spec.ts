import { Prisma } from '@prisma/client';
import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { RescheduleAppointmentUseCase } from './reschedule-appointment.use-case';

function buildTx() {
  return {} as any;
}

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('unique violation', { code: 'P2002', clientVersion: '5.22.0' });
}

describe('RescheduleAppointmentUseCase', () => {
  const actor = { sub: 'patient-1', roleMembershipId: 'membership-1', roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] } as any;
  const appointment = {
    id: 'appointment-1',
    slot_id: 'old-slot',
    patient_id: 'patient-1',
    doctor_clinic_affiliation_id: 'aff-1',
    status: 'CONFIRMED',
    visit_status: 'WAITING',
    version: 1,
  };
  // `start_at` far ahead: the PM-APPT-01 patient cutoff reads the current
  // slot through the same `slots.findById` mock, so every slot fixture must
  // be in the future unless a test is about the cutoff itself.
  const newSlot = { id: 'new-slot', doctor_clinic_affiliation_id: 'aff-1', status: 'OPEN', start_at: new Date('2099-01-01T10:00:00Z') };
  const input = { newSlotId: 'new-slot' };

  function setup() {
    const tx = buildTx();
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const appointments = { findById: jest.fn(), markRescheduled: jest.fn(), create: jest.fn() };
    const slots = { findById: jest.fn(), releaseBooked: jest.fn(), markHeld: jest.fn(), markBooked: jest.fn() };
    const holds = { create: jest.fn(), markConverted: jest.fn() };
    const audit = { record: jest.fn() };
    const outbox = { emit: jest.fn() };
    const appointmentScope = { execute: jest.fn().mockResolvedValue({ kind: 'PATIENT', patientUserId: 'patient-1' }) };
    const affiliationBilling = { execute: jest.fn().mockResolvedValue({ doctorUserId: 'doctor-user-1', clinicBranchId: 'branch-1', affiliationStatus: 'ACTIVE' }) };
    const assistantUserIds = { execute: jest.fn().mockResolvedValue(['assistant-1']) };
    const useCase = new RescheduleAppointmentUseCase(
      prisma as any,
      appointments as any,
      slots as any,
      holds as any,
      audit as any,
      outbox as any,
      appointmentScope as any,
      affiliationBilling as any,
      assistantUserIds as any,
    );
    return { tx, appointments, slots, holds, audit, outbox, appointmentScope, affiliationBilling, useCase };
  }

  it('404s when the appointment does not exist or belongs to a different patient', async () => {
    const { appointments, useCase } = setup();
    appointments.findById.mockResolvedValue(null);

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('422s (APPOINTMENT_NOT_RESCHEDULABLE) when the appointment is not CONFIRMED', async () => {
    const { appointments, useCase } = setup();
    appointments.findById.mockResolvedValue({ ...appointment, status: 'CANCELLED' });

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_RESCHEDULABLE', httpStatus: 422 });
  });

  it('404s when the new slot belongs to a different affiliation (Part 35.11)', async () => {
    const { appointments, slots, useCase } = setup();
    appointments.findById.mockResolvedValue(appointment);
    slots.findById.mockResolvedValue({ ...newSlot, doctor_clinic_affiliation_id: 'other-aff' });

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('409s (APPOINTMENT_STATE_CHANGED) when the version-guarded reschedule loses a concurrent race', async () => {
    const { appointments, slots, useCase } = setup();
    appointments.findById.mockResolvedValue(appointment);
    slots.findById.mockResolvedValue(newSlot);
    appointments.markRescheduled.mockResolvedValue(false);

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'APPOINTMENT_STATE_CHANGED', httpStatus: 409 });
  });

  it('409s (SLOT_ALREADY_BOOKED) when the new slot is no longer OPEN', async () => {
    const { appointments, slots, useCase } = setup();
    appointments.findById.mockResolvedValue(appointment);
    slots.findById.mockResolvedValue(newSlot);
    appointments.markRescheduled.mockResolvedValue(true);
    slots.markHeld.mockResolvedValue(false);

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'SLOT_ALREADY_BOOKED', httpStatus: 409 });
  });

  it('409s (SLOT_ALREADY_HELD) when the new hold insert violates the partial unique index', async () => {
    const { appointments, slots, holds, useCase } = setup();
    appointments.findById.mockResolvedValue(appointment);
    slots.findById.mockResolvedValue(newSlot);
    appointments.markRescheduled.mockResolvedValue(true);
    slots.markHeld.mockResolvedValue(true);
    holds.create.mockRejectedValue(uniqueViolation());

    await expect(useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'SLOT_ALREADY_HELD', httpStatus: 409 });
  });

  describe('patient reschedule — confirmed in one step, payment carried over (no hold, no new charge)', () => {
    function arrangePatient(paid: { payment_intent_id: string | null; remaining_balance: { toFixed: (d: number) => string } | null }) {
      const s = setup();
      s.appointments.findById.mockResolvedValue({ ...appointment, ...paid });
      s.slots.findById.mockResolvedValue(newSlot);
      s.appointments.markRescheduled.mockResolvedValue(true);
      s.slots.markHeld.mockResolvedValue(true);
      s.slots.markBooked.mockResolvedValue(true);
      s.holds.create.mockResolvedValue({ id: 'hold-2', version: 1 });
      s.holds.markConverted.mockResolvedValue(undefined);
      s.appointments.create.mockResolvedValue({ id: 'appointment-2' });
      return s;
    }

    it('moves the person the visit was booked for along with it', async () => {
      const { appointments, holds, useCase } = arrangePatient({ payment_intent_id: 'intent-1', remaining_balance: null });
      const bookedFor = { booked_for_name: 'فاطمة أحمد', booked_for_phone: '+201001234567', booked_for_governorate: 'DAK', booked_for_city: 'ميت غمر', booked_for_area: null };
      appointments.findById.mockResolvedValue({ ...appointment, payment_intent_id: 'intent-1', remaining_balance: null, ...bookedFor });

      await useCase.execute('appointment-1', input, actor);

      expect(holds.create.mock.calls[0][1]).toMatchObject({ bookedFor });
      expect(appointments.create.mock.calls[0][1]).toMatchObject({ patientId: 'patient-1', bookedFor });
    });

    it('releases the old slot, books the new one, links the replacement, audits, and returns CONFIRMED', async () => {
      const { tx, appointments, slots, holds, audit, useCase } = arrangePatient({ payment_intent_id: 'intent-1', remaining_balance: { toFixed: () => '450.00' } });

      const result = await useCase.execute('appointment-1', input, actor);

      expect(result).toEqual({ status: 'CONFIRMED', appointmentId: 'appointment-2', slotId: 'new-slot', previousAppointmentId: 'appointment-1' });
      expect(appointments.markRescheduled).toHaveBeenCalledWith(tx, 'appointment-1', 1, expect.any(Date));
      expect(slots.releaseBooked).toHaveBeenCalledWith(tx, 'old-slot', expect.any(Date));
      expect(slots.markHeld).toHaveBeenCalledWith(tx, 'new-slot');
      expect(holds.markConverted).toHaveBeenCalledWith(tx, 'hold-2', 1, expect.any(Date));
      expect(slots.markBooked).toHaveBeenCalledWith(tx, 'new-slot');
      expect(holds.create).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ slotId: 'new-slot', patientId: 'patient-1', rescheduledFromAppointmentId: 'appointment-1' }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ actorUserId: 'patient-1', action: 'scheduling_appointments.appointment.reschedule', resourceId: 'appointment-1' }),
      );
    });

    it('does not move or release a booking when the affiliation is paused', async () => {
      const { appointments, slots, affiliationBilling, useCase } = arrangePatient({ payment_intent_id: null, remaining_balance: null });
      affiliationBilling.execute.mockResolvedValue({ affiliationStatus: 'PAUSED' });

      await expect(useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'AFFILIATION_PAUSED', httpStatus: 422 });

      expect(appointments.markRescheduled).not.toHaveBeenCalled();
      expect(slots.releaseBooked).not.toHaveBeenCalled();
      expect(slots.markHeld).not.toHaveBeenCalled();
    });

    it('carries the SAME payment intent and remaining balance onto the new appointment (no second capture)', async () => {
      const { tx, appointments, useCase } = arrangePatient({ payment_intent_id: 'intent-1', remaining_balance: { toFixed: () => '450.00' } });

      await useCase.execute('appointment-1', input, actor);

      expect(appointments.create).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ paymentIntentId: 'intent-1', remainingBalance: '450.00', rescheduledFromAppointmentId: 'appointment-1' }),
      );
    });

    it('works for a pay-at-clinic appointment too (NULL balance stays NULL)', async () => {
      const { tx, appointments, useCase } = arrangePatient({ payment_intent_id: 'intent-1', remaining_balance: null });

      await useCase.execute('appointment-1', input, actor);

      expect(appointments.create).toHaveBeenCalledWith(tx, expect.objectContaining({ paymentIntentId: 'intent-1', remainingBalance: undefined }));
    });

    it('notifies patient, doctor and assistants — never emits a hold or the provider-only event', async () => {
      const { tx, outbox, useCase } = arrangePatient({ payment_intent_id: 'intent-1', remaining_balance: null });

      await useCase.execute('appointment-1', input, actor);

      const events = outbox.emit.mock.calls.map((call: unknown[]) => call[1]);
      expect(events).toEqual(['AppointmentConfirmed', 'AppointmentRescheduledForDoctor', 'AppointmentRescheduledForAssistant']);
      expect(events).not.toContain('AppointmentHeld');
      expect(outbox.emit).toHaveBeenCalledWith(tx, 'AppointmentRescheduledForDoctor', { appointmentId: 'appointment-2', doctorUserId: 'doctor-user-1' });
    });
  });

  describe('provider reschedule — the replacement appointment keeps the payment trail', () => {
    const doctorActor = { sub: 'doctor-user-1', roleMembershipId: 'membership-2', roleCode: 'DOCTOR', contextType: 'DOCTOR', permissions: [] } as any;

    function arrange(paid: { payment_intent_id: string | null; remaining_balance: { toFixed: (d: number) => string } | null }) {
      const s = setup();
      s.appointmentScope.execute.mockResolvedValue({ kind: 'DOCTOR', doctorId: 'doctor-1', affiliationIds: ['aff-1'] });
      s.appointments.findById.mockResolvedValue({ ...appointment, ...paid });
      s.slots.findById.mockResolvedValue(newSlot);
      s.appointments.markRescheduled.mockResolvedValue(true);
      s.slots.markHeld.mockResolvedValue(true);
      s.slots.markBooked.mockResolvedValue(true);
      s.holds.create.mockResolvedValue({ id: 'hold-2', version: 1 });
      s.holds.markConverted.mockResolvedValue(undefined);
      s.appointments.create.mockResolvedValue({ id: 'appointment-2' });
      return s;
    }

    it('500 fee / 50 paid / 450 remaining: the replacement still has remaining_balance 450 and the same intent', async () => {
      const { tx, appointments, useCase } = arrange({ payment_intent_id: 'intent-1', remaining_balance: { toFixed: () => '450.00' } });

      const result = await useCase.execute('appointment-1', input, doctorActor);

      expect(result).toMatchObject({ status: 'CONFIRMED', appointmentId: 'appointment-2', previousAppointmentId: 'appointment-1' });
      expect(appointments.create).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ paymentIntentId: 'intent-1', remainingBalance: '450.00', rescheduledFromAppointmentId: 'appointment-1' }),
      );
    });

    it('keeps a fully-paid appointment at 0.00', async () => {
      const { tx, appointments, useCase } = arrange({ payment_intent_id: 'intent-1', remaining_balance: { toFixed: () => '0.00' } });

      await useCase.execute('appointment-1', input, doctorActor);

      expect(appointments.create).toHaveBeenCalledWith(tx, expect.objectContaining({ remainingBalance: '0.00' }));
    });

    it('leaves it unset for a pay-at-clinic / legacy appointment (NULL stays NULL)', async () => {
      const { tx, appointments, useCase } = arrange({ payment_intent_id: 'intent-1', remaining_balance: null });

      await useCase.execute('appointment-1', input, doctorActor);

      expect(appointments.create).toHaveBeenCalledWith(tx, expect.objectContaining({ remainingBalance: undefined }));
    });
  });

  describe('approved V1 rules (PM-APPT-01/02)', () => {
    afterEach(() => jest.useRealTimers());

    function expectNothingMoved(m: ReturnType<typeof setup>) {
      expect(m.appointments.markRescheduled).not.toHaveBeenCalled();
      expect(m.slots.releaseBooked).not.toHaveBeenCalled();
      expect(m.slots.markHeld).not.toHaveBeenCalled();
      expect(m.holds.create).not.toHaveBeenCalled();
      expect(m.audit.record).not.toHaveBeenCalled();
      expect(m.outbox.emit).not.toHaveBeenCalled();
    }

    it.each(['IN_DOCTOR_ROOM', 'LEFT'])('422s (APPOINTMENT_VISIT_IN_PROGRESS) without touching slots once the visit is %s', async (visitStatus) => {
      const m = setup();
      m.appointments.findById.mockResolvedValue({ ...appointment, visit_status: visitStatus });

      await expect(m.useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'APPOINTMENT_VISIT_IN_PROGRESS', httpStatus: 422 });
      expectNothingMoved(m);
    });

    it.each([
      ['exactly at start_at', '2026-10-03T09:00:00.000Z'],
      ['after start_at', '2026-10-03T10:30:00.000Z'],
    ])('422s (APPOINTMENT_CHANGE_WINDOW_CLOSED) for a patient %s', async (_label, now) => {
      jest.useFakeTimers().setSystemTime(new Date(now));
      const m = setup();
      m.appointments.findById.mockResolvedValue(appointment);
      m.slots.findById.mockImplementation(async (_tx: unknown, id: string) =>
        id === 'old-slot' ? { id: 'old-slot', start_at: new Date('2026-10-03T09:00:00.000Z') } : newSlot,
      );

      await expect(m.useCase.execute('appointment-1', input, actor)).rejects.toMatchObject({ code: 'APPOINTMENT_CHANGE_WINDOW_CLOSED', httpStatus: 422 });
      expectNothingMoved(m);
    });

    it('lets a patient reschedule 1 ms before start_at and repeats the cutoff inside the write', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-03T08:59:59.999Z'));
      const m = setup();
      m.appointments.findById.mockResolvedValue(appointment);
      m.slots.findById.mockImplementation(async (_tx: unknown, id: string) =>
        id === 'old-slot' ? { id: 'old-slot', start_at: new Date('2026-10-03T09:00:00.000Z') } : newSlot,
      );
      m.appointments.markRescheduled.mockResolvedValue(true);
      m.slots.markHeld.mockResolvedValue(true);
      m.slots.markBooked.mockResolvedValue(true);
      m.holds.create.mockResolvedValue({ id: 'hold-2', version: 1 });
      m.appointments.create.mockResolvedValue({ id: 'appointment-2' });

      await expect(m.useCase.execute('appointment-1', input, actor)).resolves.toMatchObject({ status: 'CONFIRMED', appointmentId: 'appointment-2' });
      expect(m.appointments.markRescheduled).toHaveBeenCalledWith(expect.anything(), 'appointment-1', 1, new Date('2026-10-03T08:59:59.999Z'));
    });
  });
});
