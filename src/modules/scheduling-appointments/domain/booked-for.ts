import { Residence, toResidence } from '../../../shared/core/residence/residence';

/**
 * File 12 Part 61: an account holder may book a visit for someone else. The
 * person is described on the booking itself; there is no saved family profile
 * and no second account. `patient_id` stays the account holder (they pay, own
 * and manage the booking), so every read that means "the person being
 * examined" must look here first.
 */
export interface BookedFor {
  fullName: string;
  phone: string | null;
  residence: Residence | null;
}

/** The columns `appointment_holds` and `appointments` share, copied from hold to appointment to rescheduled appointment. */
export interface BookedForColumns {
  booked_for_name: string | null;
  booked_for_phone: string | null;
  booked_for_governorate: string | null;
  booked_for_city: string | null;
  booked_for_area: string | null;
}

export interface NewBookedFor {
  fullName: string;
  phone: string;
  residence: { governorate: string; city: string; area?: string | null };
}

export function toBookedForColumns(bookedFor: NewBookedFor): BookedForColumns {
  return {
    booked_for_name: bookedFor.fullName,
    booked_for_phone: bookedFor.phone,
    booked_for_governorate: bookedFor.residence.governorate,
    booked_for_city: bookedFor.residence.city,
    booked_for_area: bookedFor.residence.area || null,
  };
}

/** Carries the person along to the next row; `undefined` (nothing to write) when the visit is the account holder's own. */
export function copyBookedForColumns(row: BookedForColumns): BookedForColumns | undefined {
  if (!row.booked_for_name) return undefined;
  return {
    booked_for_name: row.booked_for_name,
    booked_for_phone: row.booked_for_phone,
    booked_for_governorate: row.booked_for_governorate,
    booked_for_city: row.booked_for_city,
    booked_for_area: row.booked_for_area,
  };
}

/** `null` when the visit is the account holder's own. */
export function toBookedFor(row: BookedForColumns): BookedFor | null {
  if (!row.booked_for_name) return null;
  return {
    fullName: row.booked_for_name,
    phone: row.booked_for_phone,
    residence: toResidence(row.booked_for_governorate, row.booked_for_city, row.booked_for_area),
  };
}
