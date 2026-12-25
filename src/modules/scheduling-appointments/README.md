# scheduling-appointments

**MVP** — owns `ScheduleTemplate`, `AppointmentSlot`, `AppointmentHold`, `Appointment` (see `prisma/schema/scheduling.prisma`), per File 11 Part 03.

**Appointment display contract (2026-10-03, LR-018):** patient list/detail
summaries now include `ianaTimezone` from the same owning branch already
loaded for display fields, matching the provider summary's existing field.
`startAt` and `endAt` remain unchanged UTC instants. Flutter displays and
filters calendar days using the branch zone, including DST; no schema,
authorization, booking or cancellation policy changed.

**Phase 3 (Availability) is complete**: Admin CRUD for `schedule_templates`, the `GenerateSlotsUseCase`/`SlotGenerationJob` rolling-window materialization job, and `GET /v1/doctors/{doctorId}/slots` — see `docs/FILE_12_Engineering_Decisions_And_Conventions.md` Part 33 for the engineering decisions this closed.

The worker checks recently added or updated schedule templates every five minutes and keeps the nightly full rolling-window sweep. On startup it also checks the preceding 24 hours once, so a restart or deploy can recover a backlog outside the normal fast window. A saved window can appear on the next successful check if its affiliation is public and the date has not been materialized previously; existing bookings and previously generated slots are preserved.

**Phase 4 (Appointments) is complete** (Part 35). Implemented and tested against a real local Postgres (unit + integration, `appointment-hold-concurrency.integration.spec.ts`):
- `POST /v1/appointments/hold` / `POST /v1/appointments/{holdId}/confirm` — pay-at-clinic only, Payments module doesn't exist yet (Part 35.4).
- `POST /v1/appointments/{appointmentId}/cancel` — patient or doctor side. When the doctor cancels, the paid service fee is refunded in full and returned as `refundAmount`; when the patient cancels it is `0`. `feeApplied` is always `0` (File 12 Part 59).
- `POST /v1/appointments/{appointmentId}/reschedule` — releases the old slot, creates a fresh hold on the new one (same affiliation only, Part 35.11); the patient still calls `/confirm` on the returned `holdId` (Part 35.10/35.12).
- `GET /v1/appointments` (cursor-paginated by slot `start_at`, Part 35.15) / `GET /v1/appointments/{id}` — both patient-only in this increment (Part 35.14), response shape per Part 35.17.
- `HoldExpiryJob` reaper (every minute).

All of the above are patient-only for now — doctor/clinic-staff read/write access needs a branch-scoped authorization primitive that doesn't exist yet anywhere in this codebase (Part 35.8/35.14), not just here; that's a cross-cutting `shared/core` piece for whoever builds the Provider Dashboard backend, not a gap specific to this module.

Added 2026-09-04 (Part 49): the **doctor-facing half** of this module.

`/v1/doctors/me/schedule-templates` (CRUD) un-defers Part 33.1's Admin-only
restriction, and `/v1/doctors/me/appointments` (list/detail/cancel/reschedule)
un-defers Part 35.8/35.14's patient-only restriction. Both take ownership from
`provider-directory`'s exported `ResolveDoctorScopeUseCase` — never from a
path param, and never with a cross-module query.

Neither is a second implementation. Schedule templates delegate to the same
`Create/Update/DeleteScheduleTemplateUseCase` with an `assertOwned` predicate
pushed into the write transaction; cancel and reschedule are the *same*
use-cases the patient routes call, with ownership resolved through
`ResolveAppointmentScopeUseCase` instead of a hard-coded `patient_id` check.
The Admin (`/v1/schedule-templates`) and patient (`/v1/appointments`) routes
are unchanged.

Both patient- and provider-initiated rescheduling complete in one transaction
(claim, hold, convert, book) and carry over the original payment intent.
The original appointment remains RESCHEDULED for history. A failed change
does not affect the old appointment or its slot.

An eligible old slot can be booked by a different patient, even with
RESCHEDULED or CANCELLED rows retained. PostgreSQL enforces one occupying
appointment per slot with the partial unique index in
20261202110000_allow_reuse_of_released_appointment_slots, created before
the old unconditional index is dropped. The patient move does not open
past or explicitly BLOCKED old slots or allow a new time in a PAUSED
affiliation. Materialized slots are not retroactively invalidated by template
edits; this follows the existing schedule model. The prior API revision can
run on the migrated schema. Do not recreate the unconditional index after
slot reuse, because it would reject retained history.

Added 2026-09-05 (Part 50, Payments Phase 9 — online gateway + internal
wallet, DEC-001 = Paymob): `POST /v1/appointments/{holdId}/payments`
(`InitiateOnlineAppointmentPaymentUseCase`) initiates a `CARD`/`FAWRY`/
`MOBILE_WALLET` payment against a hold — extends the hold to that method's
window (15 min Fawry / 10 min mobile wallet / unchanged 5 min card) and
returns the client-facing Paymob `redirectUrl` (`CARD` iframe, or since File 12
Part 57 the `MOBILE_WALLET` approval page) or Fawry reference (`FAWRY`, currently
disabled in the DTO), plus `appointmentId` for the client to poll
(`GET /v1/appointments/{appointmentId}`: 404 until the webhook confirms).
Paymob then redirects to `GET /v1/payments/paymob/return` (static page, never a
confirmation; see `docs/MOBILE_PAYMOB_PAYMENTS.md`). With
`ONLINE_PAYMENT_PROVIDER=kashier` (File 12 Part 58) the `redirectUrl` is
Kashier's page instead and the flow is the same. The
patient-facing Fawry payload is `{ customer: { phone } }`; it does not
accept first name, last name, or email. `MOBILE_WALLET` additionally
requires `walletMobileNumber` (`01XXXXXXXXX`/`+201XXXXXXXXX`); the old
`walletProvider` field is accepted and ignored (Paymob picks the wallet from
the number). `billingData` is required for `CARD` and optional for
`MOBILE_WALLET` (both Paymob; placeholders are sent when it is omitted). The Fawry adapter does not
forward patient billing names/email; its provider-required email field uses
a non-personal system address. The endpoint response echoes the authoritative
charge `amount` and `currency`, including the stored amount on an idempotent
retry, so the client displays the amount actually payable.
The appointment is NOT created here — only once `POST
/v1/webhooks/payments/{provider}` (`PaymentsWebhookController` +
`ProcessPaymentWebhookUseCase`) receives a signature-verified success
callback does it atomically convert the hold and confirm the appointment
(reusing the same `AppointmentHold.markConverted` race-guard `ConfirmAppointmentUseCase`
already relies on); a webhook arriving after the hold has already expired
triggers `payments`' capture-then-auto-refund path instead of confirming a
stale booking. `ConfirmAppointmentUseCase` itself gained one more
synchronous branch — `paymentMethod: 'INTERNAL_WALLET'` — alongside the
unchanged `PAY_AT_CLINIC` one. This webhook controller is hosted here
(not in `payments`) specifically to avoid a circular module import — see
its own doc comment. See `payments/README.md` for the wallet/gateway side.

### Hold payment status (2026-12-25, File 12 Part 60)

`GET /v1/appointments/{holdId}/payments` is what a client polls after opening the gateway page: `PENDING`, `FAILED`, `EXPIRED`, `CONFIRMED`, `REFUND_PENDING` or `REFUNDED`. `POST …/payments/check` asks the gateway first. Prefer them to polling `GET /v1/appointments/{appointmentId}` for a 404.

### Provider visit-status timing — revised 2026-09-25

Visit-state changes are not restricted by the appointment slot start or end.
This lets a doctor or assigned clinic assistant record an early start after a
short prior consultation, or complete a visit that ran late. The backend still
requires a confirmed appointment, the next sequential state
(`WAITING → IN_DOCTOR_ROOM → LEFT`), caller scope, and the current version;
successful changes are transactional and audited. The former
`VISIT_STATUS_TOO_EARLY` and `VISIT_STATUS_OUTSIDE_APPOINTMENT_WINDOW` rules
were removed. No appointment slot or booking lifecycle state is changed by a
visit-status update.
