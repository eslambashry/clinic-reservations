import { AppointmentStatus, PaymentMethod, VisitStatus } from '@prisma/client';
// import { computeRemainingBalance } from '../../payments/domain/payment-money.rules'; (used only by the disabled block below)
import { Residence, toResidence } from '../../../shared/core/residence/residence';
import { BookedFor, toBookedFor } from '../domain/booked-for';
import { visitNumberOf } from '../domain/visit-number';
import { AppointmentWithDoctorView } from '../infrastructure/appointment.repository';

/**
 * What the patient paid before the visit and what is left to collect at the
 * clinic. Money values are decimal strings (`"450.00"`), like every other
 * amount on this API.
 *
 * - `PAY_AT_CLINIC` (patient app or clinic-staff walk-in): nothing paid yet,
 *   the whole fee is due at the clinic.
 * - `INTERNAL_WALLET` / `CARD` / `FAWRY` / `MOBILE_WALLET`: `paidAmount` was
 *   captured online, possibly a partial amount (policy
 *   `MIN_APPOINTMENT_PAYMENT`); `remainingBalance` is the rest of the fee.
 */
export interface DoctorAppointmentPayment {
  method: PaymentMethod;
  currency: string;
  /** Service fee the patient paid (decimal string). */
  serviceFee: string;
  /**
   * Present once a refund of the fee was requested (the clinic cancelled):
   * `PENDING` until the gateway settles it. The patient sees it on the
   * cancelled appointment itself, not only in their payments (File 12 Part 60).
   */
  refundStatus?: 'PENDING' | 'COMPLETED';
  /** What goes back, from the refund itself: not always the whole fee on older payments. Present with `refundStatus`. */
  refundAmount?: string;
  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // fullAmount: string; paidAmount: string; remainingBalance: string; refundedAmount?: string; cancellationFee?: string;
}

/**
 * The Doctor Dashboard's appointment shape (File 12 Part 49.7).
 *
 * Distinct from the patient-facing `AppointmentSummary`: it carries the
 * patient's identity (which the doctor needs and the patient view must not
 * expose) and the branch timezone (the day view is rendered clinic-local),
 * and it drops the doctor's own name, which is redundant to the caller.
 *
 * The lifecycle a doctor sees is the `AppointmentStatus` enum already in the
 * schema — `CONFIRMED`, `CANCELLED`, `RESCHEDULED`, `COMPLETED` are the four
 * states this surface acts on; `HELD`/`EXPIRED` are pre-confirmation
 * booking-funnel states a doctor never sees, since an appointment row is
 * only created at confirm time (Part 35.1).
 */
export interface DoctorAppointmentSummary {
  appointmentId: string;
  status: AppointmentStatus;
  visitStatus: VisitStatus;
  version: number;
  /** The patient's number at the clinic that day; `null` when the appointment no longer holds its slot (File 12 Part 62). */
  visitNumber: number | null;
  slotId: string;
  startAt: Date;
  endAt: Date;
  doctorClinicAffiliationId: string;
  clinicId: string;
  clinicName: string;
  clinicBranchId: string;
  clinicBranchPhone: string;
  clinicAddressLine1: string;
  clinicCity: string;
  /** IANA zone of the owning branch — `startAt`/`endAt` stay UTC ISO-8601 (File 11 Part 04). */
  ianaTimezone: string;
  /** The account holder. When `bookedFor` is set they booked the visit but are not the person being examined. */
  patientId: string;
  patientName: string;
  patientPhone: string;
  /** Where the account holder lives, as they entered it. `null` when unknown, and always `null` when `bookedFor` is set. */
  patientResidence: Residence | null;
  /** The person being examined when it is not the account holder (File 12 Part 61). */
  bookedFor: BookedFor | null;
  cancelledReason: string | null;
  cancelledBy: string | null;
  rescheduledFromAppointmentId: string | null;
  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // /** `null` only when the appointment has no payment intent on record. */
  // payment: DoctorAppointmentPayment | null;
  createdAt: Date;
}

function fullName(user: { first_name: string | null; last_name: string | null }): string {
  return [user.first_name, user.last_name].filter((part): part is string => !!part).join(' ');
}

interface AppointmentPaymentSource {
  payment_intent: {
    method: PaymentMethod;
    amount: { toFixed(digits: number): string };
    full_amount: { toFixed(digits: number): string } | null;
    currency: string;
    refunds?: { amount: { toFixed(digits: number): string }; status: string }[];
  } | null;
  remaining_balance: { toFixed(digits: number): string } | null;
}

/** Shared by both the doctor view and the patient-facing `AppointmentSummary` — same payment shape, same intent row, just exposed on two different response DTOs. */
export function toAppointmentPayment(appointment: AppointmentPaymentSource): DoctorAppointmentPayment | null {
  const intent = appointment.payment_intent;
  if (!intent) return null;
  // Fee-only flow: the only money in the app is the service fee; consult fee / remaining balance are not exposed.
  const refunds = intent.refunds ?? [];
  return {
    method: intent.method,
    currency: intent.currency,
    serviceFee: intent.amount.toFixed(2),
    ...(refunds.length > 0 && {
      refundStatus: refunds.every((refund) => refund.status === 'COMPLETED') ? ('COMPLETED' as const) : ('PENDING' as const),
      refundAmount: (refunds.reduce((cents, refund) => cents + Math.round(Number(refund.amount.toFixed(2)) * 100), 0) / 100).toFixed(2),
    }),
  };
}

// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
/*
export function toAppointmentPayment(appointment: AppointmentPaymentSource): DoctorAppointmentPayment | null {
  const intent = appointment.payment_intent;
  if (!intent) return null;

  if (intent.method === 'PAY_AT_CLINIC') {
    const fullAmount = intent.amount.toFixed(2);
    return { method: intent.method, currency: intent.currency, fullAmount, paidAmount: '0.00', remainingBalance: fullAmount };
  }

  const paidAmount = intent.amount.toFixed(2);
  const refund = summarizeRefund(intent.amount, intent.refunds);
  // `full_amount` is null on intents created before partial payments existed,
  // where `amount` was always the whole fee.
  const fullAmount = (intent.full_amount ?? intent.amount).toFixed(2);
  return {
    method: intent.method,
    currency: intent.currency,
    fullAmount,
    paidAmount,
    remainingBalance: appointment.remaining_balance?.toFixed(2) ?? computeRemainingBalance(fullAmount, paidAmount),
    ...refund,
  };
}

*/

/** Sums the completed refunds on an intent; the fee kept is what was paid minus what went back. `{}` when nothing was refunded. */
function summarizeRefund(
  paid: { toFixed(digits: number): string },
  refunds: { amount: { toFixed(digits: number): string }; status: string }[] | undefined,
): { refundedAmount?: string; cancellationFee?: string } {
  const completed = (refunds ?? []).filter((refund) => refund.status === 'COMPLETED');
  if (completed.length === 0) return {};
  // Cents, so the sum and the difference stay exact.
  const refundedCents = completed.reduce((total, refund) => total + Math.round(Number(refund.amount.toFixed(2)) * 100), 0);
  const paidCents = Math.round(Number(paid.toFixed(2)) * 100);
  return {
    refundedAmount: (refundedCents / 100).toFixed(2),
    cancellationFee: (Math.max(paidCents - refundedCents, 0) / 100).toFixed(2),
  };
}

export function toDoctorAppointmentSummary(appointment: AppointmentWithDoctorView): DoctorAppointmentSummary {
  const branch = appointment.affiliation.clinic_branch;
  const bookedFor = toBookedFor(appointment);
  const { patient } = appointment;
  return {
    appointmentId: appointment.id,
    status: appointment.status,
    visitStatus: appointment.visit_status,
    version: appointment.version,
    slotId: appointment.slot_id,
    visitNumber: visitNumberOf(appointment),
    startAt: appointment.slot.start_at,
    endAt: appointment.slot.end_at,
    doctorClinicAffiliationId: appointment.doctor_clinic_affiliation_id,
    clinicId: branch.clinic.id,
    clinicName: branch.clinic.brand_name,
    clinicBranchId: branch.id,
    clinicBranchPhone: branch.phone,
    clinicAddressLine1: branch.address.line1,
    clinicCity: branch.address.city,
    ianaTimezone: branch.iana_timezone,
    patientId: appointment.patient.id,
    patientName: fullName(appointment.patient),
    patientPhone: appointment.patient.phone,
    patientResidence: bookedFor ? null : toResidence(patient.residence_governorate, patient.residence_city, patient.residence_area),
    bookedFor,
    cancelledReason: appointment.cancelled_reason,
    cancelledBy: appointment.cancelled_by,
    rescheduledFromAppointmentId: appointment.rescheduled_from_appointment_id,
    // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
    // payment: toAppointmentPayment(appointment),
    createdAt: appointment.created_at,
  };
}
