import { AppointmentStatus } from '@prisma/client';

/**
 * File 12 Part 62: the number a patient is called by on the day of the visit.
 * It belongs to the slot. A cancelled or moved appointment has none, because
 * another patient may already hold its slot, and with it the number.
 * `null` also for slots generated before numbers existed.
 */
export function visitNumberOf(appointment: { status: AppointmentStatus; slot: { visit_number: number | null } }): number | null {
  // Same rule as the `appointments_occupying_slot_id_key` unique index.
  const holdsSlot = appointment.status !== 'CANCELLED' && appointment.status !== 'RESCHEDULED';
  return holdsSlot ? appointment.slot.visit_number : null;
}
