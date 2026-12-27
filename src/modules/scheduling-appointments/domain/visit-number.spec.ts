import { AppointmentStatus } from '@prisma/client';
import { visitNumberOf } from './visit-number';

describe('visitNumberOf', () => {
  const of = (status: AppointmentStatus, visit_number: number | null = 7) => visitNumberOf({ status, slot: { visit_number } });

  it.each<AppointmentStatus>(['CONFIRMED', 'COMPLETED', 'NO_SHOW'])('gives the slot number while the appointment holds it (%s)', (status) => {
    expect(of(status)).toBe(7);
  });

  it.each<AppointmentStatus>(['CANCELLED', 'RESCHEDULED'])('gives none once the slot may belong to another patient (%s)', (status) => {
    expect(of(status)).toBeNull();
  });

  it('gives none for a slot generated before numbers existed', () => {
    expect(of('CONFIRMED', null)).toBeNull();
  });
});
