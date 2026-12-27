/** Where a patient lives, kept exactly as they entered it (File 12 Part 61). */
export interface Residence {
  /** One of `EGYPT_GOVERNORATE_CODES`. */
  governorate: string;
  /** City or markaz. */
  city: string;
  /** Village, neighbourhood or area. */
  area: string | null;
}

/** `null` until both required parts exist, so no client ever renders half a residence. */
export function toResidence(governorate: string | null, city: string | null, area: string | null): Residence | null {
  return governorate && city ? { governorate, city, area: area || null } : null;
}
