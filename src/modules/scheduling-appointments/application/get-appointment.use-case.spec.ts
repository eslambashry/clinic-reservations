import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { GetAppointmentUseCase } from './get-appointment.use-case';

describe('GetAppointmentUseCase', () => {
  const actor = { sub: 'patient-1', roleMembershipId: 'membership-1', roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] } as any;
  const appointment = {
    id: 'appointment-1',
    slot_id: 'slot-1',
    patient_id: 'patient-1',
    doctor_clinic_affiliation_id: 'aff-1',
    status: 'CONFIRMED',
    cancelled_reason: null,
    rescheduled_from_appointment_id: null,
    slot: { start_at: new Date('2026-09-01T09:00:00Z'), end_at: new Date('2026-09-01T09:20:00Z') },
    affiliation: {
      doctor: { id: 'doctor-1', user: { first_name: 'Mona', last_name: 'Fahmy' } },
      clinic_branch: {
        id: 'branch-1',
        phone: '+20 100 000 0000',
        iana_timezone: 'Africa/Cairo',
        clinic: { brand_name: 'Nour Clinic' },
        address: { line1: '12 Tahrir St', city: 'Cairo' },
      },
    },
  };

  function setup() {
    const prisma = {};
    const appointments = { findByIdWithSlotTimes: jest.fn() };
    const useCase = new GetAppointmentUseCase(prisma as any, appointments as any);
    return { appointments, useCase };
  }

  it('404s when the appointment does not exist or belongs to a different patient', async () => {
    const { appointments, useCase } = setup();
    appointments.findByIdWithSlotTimes.mockResolvedValue(null);

    await expect(useCase.execute('appointment-1', actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('404s when the appointment belongs to a different patient', async () => {
    const { appointments, useCase } = setup();
    appointments.findByIdWithSlotTimes.mockResolvedValue({ ...appointment, patient_id: 'someone-else' });

    await expect(useCase.execute('appointment-1', actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('maps the appointment + slot into a flat summary', async () => {
    const { appointments, useCase } = setup();
    appointments.findByIdWithSlotTimes.mockResolvedValue(appointment);

    const result = await useCase.execute('appointment-1', actor);

    expect(result).toEqual({
      appointmentId: 'appointment-1',
      status: 'CONFIRMED',
      slotId: 'slot-1',
      startAt: appointment.slot.start_at,
      endAt: appointment.slot.end_at,
      doctorClinicAffiliationId: 'aff-1',
      cancelledReason: null,
      rescheduledFromAppointmentId: null,
      doctorId: 'doctor-1',
      doctorName: 'Mona Fahmy',
      clinicBranchId: 'branch-1',
      clinicName: 'Nour Clinic',
      clinicAddressLine1: '12 Tahrir St',
      clinicCity: 'Cairo',
      clinicPhone: '+20 100 000 0000',
      ianaTimezone: 'Africa/Cairo',
      payment: null,
    });
  });

  it('maps the payment intent into the same payment breakdown the doctor view uses', async () => {
    const { appointments, useCase } = setup();
    appointments.findByIdWithSlotTimes.mockResolvedValue({
      ...appointment,
      payment_intent: { method: 'CARD', amount: { toFixed: () => '12.00' }, full_amount: null, currency: 'EGP' },
    });

    const result = await useCase.execute('appointment-1', actor);

    expect(result.payment).toEqual({
      method: 'CARD',
      currency: 'EGP',
      serviceFee: '12.00',
    });
  });

  it.each([
    ['PENDING', ['REQUESTED'], '7.50'],
    ['PENDING', ['FAILED'], '7.50'],
    ['PENDING', ['COMPLETED', 'PROCESSING'], '15.00'],
    ['COMPLETED', ['COMPLETED'], '7.50'],
  ])('tells the patient the fee refund is %s for refunds %j', async (refundStatus, statuses, refundAmount) => {
    const { appointments, useCase } = setup();
    appointments.findByIdWithSlotTimes.mockResolvedValue({
      ...appointment,
      status: 'CANCELLED',
      payment_intent: {
        method: 'CARD', amount: { toFixed: () => '12.00' }, full_amount: null, currency: 'EGP',
        refunds: statuses.map((status) => ({ amount: { toFixed: () => '7.50' }, status })),
      },
    });

    await expect(useCase.execute('appointment-1', actor)).resolves.toMatchObject({ payment: { serviceFee: '12.00', refundStatus, refundAmount } });
  });
});
