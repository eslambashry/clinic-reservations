# provider-directory

**MVP** — owns `Doctor`, `Clinic`, `ClinicBranch`, `DoctorClinicAffiliation`, `Pharmacy`, `PharmacyBranch`, `Specialty`, `Address`, `ProviderVerificationDocument` (see `prisma/schema/provider-directory.prisma`), per File 11 Part 03.

Phase 2 (complete): directory CRUD + manual verification workflow (Admin-only, File 11 07.3) + public search/detail (`GET /v1/doctors/search`, File 10 §2.3). Engineering decisions specific to this phase are recorded in `FILE_12_Engineering_Decisions_And_Conventions.md` Part 32 — read that before touching this module (name/photo storage gap, branch-vs-top-level verification scope, admin CRUD surface, `@OptionalAuth()`, search query additions, deferred role_membership provisioning).

Added 2026-08-28 (Part 37): `GET /v1/pharmacy-branches/search` — a pharmacy-search contract no source doc defines, filling the same category of gap Part 32 closed for doctors. The branch, not the pharmacy chain, is the searchable/browsable unit (only a branch has an address/phone).

2026-10-03: doctor and pharmacy-branch search cursors are sort-bound (`decodeSortBoundCursor`, `shared/core/pagination/cursor.util.ts`). A cursor carries `s` (its sort key), and replaying it under a different sort is rejected as `400 VALIDATION_ERROR`. Before this change, a name cursor sent with `lat`/`lng`, which switches the default sort to distance, failed in Postgres as `brand_name::numeric`. Cursors issued before this change carry no `s` and are rejected the same way.

Emits `ProviderVerified` (`{ providerType: 'DOCTOR'|'CLINIC'|'PHARMACY', providerId }`) on `POST /{doctors|clinics|pharmacies}/{id}/verify` — no consumer registered yet (Notifications is Phase 8), expected quiet backlog per File 11 Part 20.

Added 2026-09-04 (Part 49): the **doctor-scoped ownership primitive**,
`ResolveDoctorScopeUseCase` — resolves the calling doctor and their
affiliations from the JWT and is **exported** for `scheduling-appointments`
to reuse. Part 33.1 and Part 35.8/35.14 each deferred doctor self-service for
want of exactly this; it is built once, here, in the module that owns
`doctors`/`doctor_clinic_affiliations`, rather than re-derived per endpoint.

On top of it, the Doctor Dashboard's clinic surface: `GET /v1/doctors/me/clinics`,
`PATCH /v1/doctors/me/clinics/branches/{branchId}` (operational data only —
phone, timezone, street/city) and `PATCH /v1/doctors/me/clinics/affiliations/{id}`
(`ACTIVE`/`PAUSED`). Legal clinic data (`legal_name`, `tax_id`) is never
returned to a doctor, verification stays Admin-only, and **nothing on this
surface deletes** — pausing an affiliation is the only deactivation, and it
never touches appointments patients already booked.

Branch contact phone fields on clinic and pharmacy branch create/update DTOs
accept E.164 numbers up to 15 digits, including landlines. User, assistant, and
staff identity phone fields remain restricted to Egyptian mobile numbers.
Provider self-registration retains its separate phone mapping as described in
ADR-005 until product confirms whether that field is the doctor's phone or the
clinic branch's contact number.

2026-10-03 (LR017): `Specialty.code` declares the existing PostgreSQL
`gen_random_uuid()` default through Prisma `dbgenerated`. The previous Prisma
`uuid()` declaration generated UUIDv4 values in the client while the deployed
2026-09-23 migration also installed a database UUIDv4 default, leaving schema
parity drift. A new forward migration reasserts that existing database default;
historical migrations, specialty codes, API fields and foreign keys are unchanged.
The specialty repository still creates with name and optional parent only.
`specialty-default.integration.spec.ts` checks the actual column default, verifies
that Prisma omits `code` from the insert, and reads back the generated UUIDv4.

### Directory visibility after onboarding

An admin verifies the doctor and the clinic separately. A doctor needs an active affiliation to a verified branch of a verified clinic before appearing in public search. Search around a location additionally requires the real branch latitude/longitude and a match within the query radius. Admin doctor detail returns an admin-only `directoryReadiness` block showing these states. The admin review screen offers explicit clinic approval and location correction. It does not automatically approve a pending or suspended entity.

Mobile registration optionally sends `clinic_lat` and `clinic_lng` together. They are saved on the clinic branch address. Older clients can still submit without a pin. For existing records with missing coordinates, review and save the actual location from the admin screen; do not guess from a city or re-verify suspended entities. Deploy the backend before clients that send the new fields.
