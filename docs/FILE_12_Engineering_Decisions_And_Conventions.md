# FILE 12 — Engineering Decisions & Build Conventions
**Version:** v1.0
**Depends on:** `FILE_11_Backend_API_Database_Engineering_Specification.md` (architecture/API/DB authority) · `FILE_10_Implementation_Readiness_Open_Decisions.md` (product `DEC-XXX` authority)
**Convention used throughout:** same as File 11 — `REF` = already decided upstream, cited not repeated. `DECIDED` = resolved in *this* document, with rationale, because File 10/11 explicitly delegated the choice to engineering. `OPEN` = still genuinely undecided, not to be silently filled in. `DEFERRED` = decided to not build yet, tied to a roadmap phase.

## PART 01 — Purpose

File 11 specifies *what* the backend must do (architecture, API contract, schema, transactional rules). It deliberately stops short of engineering-level implementation choices (framework, libraries, folder layout) — several of these are named explicitly as blocking and unresolved (Part 29, `DEC-B01`, `DEC-B04`...).

This file resolves everything needed to start writing code **without inventing anything mid-task**. Every future prompt/task in this repo should:
1. Check File 10/11 for the *business rule or contract*.
2. Check this file for the *engineering pattern* (which library, which folder, which convention).
3. Only if neither answers the question, treat it as a genuinely new decision — add it here with rationale before writing code that depends on it, rather than deciding it silently inside an unrelated diff.

Nothing in this file overrides File 10/11. Where this file states a concrete value for something File 11 left as an `OPEN DECISION` with no product impact (e.g. exact TTLs), it is adopting File 11's own stated recommended default — not inventing a new number.

---

## PART 02 — Runtime & Framework (resolves `DEC-B01`)

| Item | Decision |
|---|---|
| Language | TypeScript, strict mode (already set in `tsconfig.json`) |
| Runtime | Node.js 20 LTS |
| HTTP framework | **NestJS 10** — confirmed with Tech Lead (this document), resolving `DEC-B01` |
| ORM | Prisma (already in use — `package.json`, `prisma/schema/*`) |
| Package manager | npm (`package-lock.json` is the committed lockfile; delete the stray untracked `pnpm-lock.yaml` rather than maintaining two) |

**Why NestJS, not Fastify/Express (rationale, for anyone revisiting this):** File 11 Part 02.2/02.3 requires (a) a strict layered architecture, (b) module boundaries that are enforced not just documented, (c) cross-cutting concerns implemented once and applied everywhere via a central mechanism, not copy-pasted per route. Nest's primitives map onto these requirements directly instead of needing custom infrastructure built to simulate them:

| File 11 requirement | Nest primitive |
|---|---|
| Auth/RBAC middleware (Part 02.3) | `Guard` |
| Correlation-ID propagation (Part 02.3) | `Middleware` + request-scoped context |
| Error-envelope normalization (Part 02.3, Part 06) | Global `ExceptionFilter` |
| Idempotency-key handling (Part 02.3, Part 11) | `Interceptor` |
| Input validation, allowlist-only (Part 04) | Global `ValidationPipe` (`whitelist: true, forbidNonWhitelisted: true`) |
| Module boundaries, no cross-module table reach (Part 01/02.1) | Nest `Module` encapsulation — a module only exports what it intends other modules to call |
| Two processes sharing domain logic (API + worker, Part 02.1) | Two Nest application contexts (`NestFactory.create` for API, `NestFactory.createApplicationContext` for worker) bootstrapping the *same* `AppModule` — business logic is written once, not duplicated between processes |

---

## PART 03 — Infrastructure already decided (evidence in repo, not re-decided here)

| Component | Value | Evidence |
|---|---|---|
| Database | Neon Postgres (pooled `DATABASE_URL` + direct `DIRECT_URL`) | `src/db/client.ts` comment, `package.json` keywords |
| Cache/session/queue backing | Redis | `package.json` keywords, `docker-compose.yml` present |
| Object storage, payment gateway, secrets manager, WAF | **OPEN** — untouched, per File 11 `DEC-001`/`DEC-B02`/`DEC-B03` and File 10 `DEC-009`. Not needed until the phase that requires them (Part 10 below) — do not pre-integrate a vendor speculatively. |

---

## PART 04 — Library/tooling stack (`DECIDED`, each tied to a File 11 requirement)

| Concern | Choice | Why this one |
|---|---|---|
| Validation | `class-validator` + `class-transformer` | Native to Nest's `ValidationPipe`/DTO pattern — zero adapter glue. Decorator-based DTOs double as the input contract and (with `@nestjs/swagger`) the OpenAPI schema, so the contract is written once. |
| Structured logging | `pino` via `nestjs-pino` | Satisfies Part 24 (JSON logs, correlation ID on every line) with a maintained Nest integration instead of hand-wrapping a logger; `nestjs-pino` auto-attaches request-scoped fields. |
| Correlation ID propagation | Node's built-in `AsyncLocalStorage`, wrapped in one `RequestContextService` (`src/shared/core/context/`) | The requirement (Part 02.3: thread an ID through logging/errors/downstream calls without passing it as a manual parameter everywhere) is exactly what `AsyncLocalStorage` is for. A ~20-line wrapper is enough — not worth an extra dependency for something the runtime already solves. |
| Access tokens | `@nestjs/jwt` | Short-lived JWT carrying `userId` + active role-membership context (File 11 07.1) — standard, no need for Passport's strategy abstraction since there is exactly one token-verification path, not multiple login strategies. |
| Refresh tokens | Node `crypto.randomBytes` (opaque token) + **SHA-256** hash for storage/lookup | File 11 07.1 requires refresh tokens to be **opaque, not JWT**, stored hashed, rotated on every use. SHA-256, not argon2: `/token/refresh` and `/logout` present only the raw token with no other lookup key, so the row must be found by `WHERE token_hash = ?` — argon2 salts every hash differently, so re-hashing the presented token would never equal the stored hash, making equality lookup impossible. SHA-256 is deterministic and safe here specifically because the token itself is a 48-byte crypto-random value (384 bits of entropy) — brute-forcing it is infeasible regardless of hash speed, unlike a 6-digit OTP code. |
| OTP codes | `argon2` hash (`otp_requests.code_hash`) | Looked up by `otp_requests.id` (from the request), then verified with `argon2.verify(hash, candidate)` — no equality-lookup-by-hash needed, so argon2's slow, salted verification (OWASP-recommended over bcrypt) is the right choice where it matters: a 6-digit code is low-entropy and must resist brute force. |
| Rate limiting | `@nestjs/throttler` | Implements Part 04's per-user/per-IP limiting with per-endpoint overrides via decorator — pragmatic sliding-window implementation of the "token-bucket" requirement; exact enforcement algorithm is an implementation detail, the per-endpoint configurability is what Part 04 actually requires. |
| Redis client | `ioredis` | De facto standard, cluster-ready, typed. |
| Scheduled jobs (hold-expiry sweep, no-show sweep, prescription-upload cleanup, settlement batch — Part 27) | `@nestjs/schedule` (`@Cron`), running inside the **worker** application context only, never the API process | Keeps cron logic declarative and colocated with the domain module it belongs to (e.g. the hold-expiry sweep lives in `scheduling-appointments`, not a generic "jobs" dumping ground). |
| Outbox worker (Part 20) | Hand-written polling loop against `outbox_events` using `SELECT ... FOR UPDATE SKIP LOCKED` (Prisma `$transaction` + `$queryRaw` for the locking read, ORM for the update) | Part 20 already specifies the exact mechanism (an `outbox_events` table drained by a worker) — introducing a second queue library (e.g. pg-boss/BullMQ) on top would be an unrequested extra moving part. `SKIP LOCKED` is the standard Postgres pattern for exactly this and needs no library. |
| Testing | `Jest` + `@nestjs/testing` (`TestingModule`) for unit/integration, `supertest` (via Nest's own e2e testing utilities) for API/contract tests | Nest's own tooling and documentation are Jest-first; deviating adds friction for no benefit at this project's scale. Matches File 11 Part 26's test-type breakdown (unit / integration / API-contract / concurrency / E2E). |
| API documentation | `@nestjs/swagger`, generated from the same `class-validator` DTOs | One source of truth for the contract instead of hand-maintained docs drifting from the code. |
| IANA timezone math (Phase 3, Part 33.4) | `luxon` | First need for real timezone-aware local-time math (a schedule template's `"HH:mm"` + a branch's `iana_timezone` → a correct, DST-safe UTC instant, File 11 Part 12). Better-typed, immutable API than hand-rolling with the native `Date`/`Intl` objects, and lighter than `moment-timezone` (unmaintained) for a single, well-scoped conversion need. |

---

## PART 05 — Canonical module structure

Every domain module under `src/modules/<name>/` follows File 11 Part 02.2's four layers exactly, as Nest sub-folders:

```
src/modules/<name>/
  api/
    <name>.controller.ts       # routing only — delegates to application layer, no business logic
    dto/                       # class-validator request/response DTOs
  application/
    *.use-case.ts              # one class per use-case; orchestrates domain + repositories; owns the transaction boundary
  domain/
    *.entity.ts / *.rules.ts   # business rules, state machines (e.g. AppointmentStateMachine) — no Prisma/HTTP imports here
  infrastructure/
    *.repository.ts            # Prisma-backed persistence, implements a domain-defined interface
  <name>.module.ts              # wires the above; explicitly declares what it exports for other modules to call
```

**Rules that make the module boundary real, not just organizational:**
- A module may only be called by another module through its exported **application-layer service**, injected via Nest DI — never by importing another module's `infrastructure/` repository or Prisma model directly. This is the concrete mechanism for File 11 Part 01's "cross-module reads happen through an internal service call, not a join."
- The `domain/` layer never imports from `api/` or from `@nestjs/*` — it must stay framework-agnostic business logic, testable without Nest or Postgres running (Part 02.2's "dependency direction is strictly downward").
- Cross-cutting infrastructure (Prisma client, Redis client) lives in `src/shared/kernel/` as Nest providers, injected into repositories — never instantiated ad hoc inside a module.

Shared/central code:
```
src/shared/
  core/
    auth/          # RbacGuard, JwtAuthGuard, @CurrentUser() decorator, @Roles() decorator
    context/       # RequestContextService (AsyncLocalStorage-based correlation ID)
    errors/        # domain exception classes + global ErrorEnvelopeFilter (Part 06 shape)
    idempotency/   # IdempotencyInterceptor
    logging/       # LoggingModule (nestjs-pino config)
    middleware/    # CorrelationIdMiddleware
    outbox/         # OutboxService.emit() (writes within the caller's transaction) + OutboxWorker (Part 20)
  kernel/
    prisma/        # PrismaService (Nest-wrapped src/db/client.ts), transaction helper
    redis/         # RedisModule/RedisService
  config/           # typed config module (env parsing + the constants registry, Part 08)
```

---

## PART 06 — Process topology

Two entrypoints, one codebase, per File 11 Part 02.1's "modular monolith + worker" decision:

- `src/main.ts` — HTTP API process. Bootstraps `AppModule` with `NestFactory.create`, registers global pipe/filter/interceptors, listens on a port.
- `src/worker.ts` — background process. Bootstraps the **same** `AppModule` with `NestFactory.createApplicationContext` (no HTTP listener), then starts the outbox drain loop and `@nestjs/schedule` cron jobs.

Domain/application/infrastructure code is identical either way — only the entrypoint differs. This is what prevents the "two processes" requirement from turning into two parallel implementations of the same business logic.

---

## PART 07 — Cross-cutting implementation notes

- **Success response shape:** File 11 Part 06 only specifies the *error* envelope (`{ success: false, error: {...} }`). For consistency, successful responses use the mirrored shape `{ success: true, data: <payload>, requestId, correlationId }` via a global `ResponseInterceptor`. This is an inferred convention (not explicitly in File 11) — flagged here so it's a documented, deliberate choice rather than something reinvented per-controller.
- **`outbox_events` schema:** Part 20 names the table and its core columns (`id, event_name, payload jsonb, created_at, processed_at nullable`) but its own retry/dead-letter prose implies more. Adding, consistent with every other table's conventions (Part 08 of File 11): `status enum(PENDING, PROCESSING, PROCESSED, FAILED)`, `attempts int default 0`, `last_error text?`, `updated_at`, `version`. This table is added to `prisma/schema/shared.prisma` at Phase 0 (foundation), even though nothing consumes it until Phase 8 (Notifications) — so early modules (Identity, Appointments) have somewhere to write events from day one instead of that plumbing being retrofitted later.
- **`settlements` table:** referenced by name in File 11 Part 03/13 (renamed from `payout_batches`) but never given a column spec anywhere in File 10/11. **OPEN** — do not invent its schema now; design it when Phase 5 (Payments) actually reaches settlement batching, grounded in Part 13's description at that time.
- **RBAC guard:** reads the JWT's active `role_membership` context claim (File 11 07.1) and checks it against a `@Roles(...)` / `@Permissions(...)` decorator on the route — never a manual `if (user.role === ...)` check inline in a controller or use-case. Authorization rules belong in one place (Part 07.2's matrix) so they can be audited as a set, not scattered per-endpoint.
- **Audit logging:** written inside the *same* Prisma transaction as the business state change (File 11 Part 03's `audit` row, "never async-only"), via an `AuditService` called from the application-layer use-case — never from the outbox (the outbox is for async side effects like notifications, not the audit record itself, which must be synchronous and transactional).

---

## PART 08 — Config & constants registry

Single source (`src/shared/config/`), env-overridable, defaulting to File 11 Part 29's own stated recommendations — no magic numbers scattered through business logic:

| Constant | Default | Source |
|---|---|---|
| Access token TTL | 30 min | File 11 `DEC-B08` recommended default |
| Refresh token TTL | 30 days | File 11 `DEC-B08` recommended default |
| Appointment hold TTL | 5 min | File 11 Part 12 (already stated as decided, matches Flutter doc) |
| No-show grace period | 15 min | File 11 Part 12 / `DEC-B11` recommended default |
| Cancellation fee | Read from `policy_configs` at request time | Never hardcoded — File 11 Part 12 explicitly requires server-side computation from policy config, not a constant |
| Rate limits | Conservative per-endpoint defaults (documented next to each controller's `@Throttle()`), revisited from real traffic | `DEC-B09` — explicitly delegated to engineering discretion with instruction to "start conservative, tune from real traffic"; not a product decision to seek approval for, but each value must be logged here when set, not buried in a decorator with no explanation |

---

## PART 09 — Naming & response conventions

- Follows File 11 Part 08 exactly for DB naming (`snake_case`, `<table>_<column>_enum`) — already reflected in `prisma/schema/*`.
- REST resources/routes: plural nouns, `kebab-case` where multi-word (`/v1/pharmacy-orders`), matching File 11 Part 05's contract.
- DTO fields: `camelCase` in the API layer (JSON convention), mapped to `snake_case` Prisma models at the repository boundary — the mapping happens once, in `infrastructure/`, never leaks either convention into the wrong layer.
- HTTP status/error codes: exactly File 11 Part 06's table — new error codes must follow the same `SCREAMING_SNAKE_CASE` pattern and be added to that table's spirit (categorized under Authentication/Authorization/Validation/Conflict/etc.), not invented ad hoc per endpoint.

---

## PART 10 — Build order (task checklist for future prompts)

Mirrors File 11 Part 28 + "Backend Engineering Starting Point" — use this as the literal task order unless the user directs otherwise:

1. **Phase 0 — Foundation.** Install NestJS + Part 04's libraries; scaffold `src/main.ts`/`src/worker.ts`/`AppModule`; implement `shared/core/*` and `shared/kernel/*` for real (replacing today's stub files); add `outbox_events` to the schema; health-check endpoint. *No product/business logic yet.*
2. **Phase 1 — Identity & Auth.** OTP request/verify, token issuance/rotation/refresh, `role_memberships`. Exit: a client can authenticate end-to-end.
3. **Phase 2 — Provider Directory.** Directory CRUD + manual verification. Exit: Admin can verify a seeded doctor.
4. **Phase 3 — Availability.** Schedule templates + slot generation job. Exit: real, correctly-timezoned slots via `GET /doctors/{id}/slots`.
5. **Phase 4 — Appointments.** Hold/confirm/cancel/reschedule + concurrency tests written alongside, not after (File 11 Part 26 requires this explicitly).
6. **Phase 5 — Payments (pay-at-clinic only).** Ledger mechanics; no gateway integration (`DEC-001` stays open).
7. **Phase 6 — Prescriptions.** Upload, quality-check gate, pharmacist review — the OCR-never-trusted-alone rule (File 10 §7.3) must be enforced by a real DB constraint/check, not just application-layer discipline.
8. **Phase 7 — Pharmacy Fulfillment.** Broadcast/quote/substitution/order lifecycle, first-accept-wins concurrency test.
9. **Phase 8 — Notifications.** Outbox worker goes live for real; tier routing; `SAFETY_CRITICAL` non-disableable rule enforced.
10. **Phase 9 — Delivery (MVP-lite).** Manual status tracking only.
11. **Phases 10–12 — hardening/testing/production readiness**, per File 11 Part 28 — not started until 1–9 are functionally complete.

Each phase's exit criteria (File 11 Part 28's table) is the Definition of Done — a phase isn't "next" material until the previous one's exit criterion is actually met, not just coded.

---

## PART 11 — Explicitly deferred (do not build without a new explicit go-ahead)

Everything File 11 Part 03 marks **POSTPONE** (Encounter/EMR, Reviews, Fraud automation, Analytics, Family Accounts, Laboratory) — schema stays as-is in `prisma/schema/postponed.prisma`, no controllers/use-cases/services. Also deferred, per their own File 11 status: payment gateway integration (`DEC-001`), object storage vendor (Part 19, needed starting Phase 6), secrets manager (`DEC-B02`), WAF (`DEC-B03`), virus scanning on uploads (`DEC-B07`), cross-region backup (`DEC-B06`), read replicas/partitioning (Part 08), OpenTelemetry tracing (reasonable per Part 24 but not before Phase 10 hardening — no need to pay that complexity cost during Phase 0–9 feature building).

---

## PART 12 — Operating rules for generating code against this file

- Every new business constant (a fee, a TTL, a grace period, a limit) must either come from `policy_configs` (if it's something Admin can tune) or be added to Part 08's registry with its source cited — never a bare literal inside a use-case.
- Every new module must follow Part 05's structure exactly; deviating (e.g. putting Prisma calls in a controller) is a defect, not a style preference.
- Before implementing anything not explicitly covered by File 10/11/this file, stop and add the decision here first (with rationale) rather than deciding it inline as a side effect of an unrelated task.
- Don't build ahead of the Part 10 order — e.g. don't wire real payment-gateway calls while still in Phase 5, don't add Lab/Reviews code because a table already exists for them.

---

## PART 32 — Phase 2 (Provider Directory) Decisions

Resolved per this Part 12's own operating rule — File 10/11 specify the business rules (manual verification, invisible-until-`VERIFIED`, Postgres+PostGIS search) but leave the following implementation gaps, closed here before Phase 2 code was written:

1. **Display name / photo storage.** No source doc defines where a person's display name lives — `users` has only `phone`/`email`; `doctors` has no name column — yet File 11 05.2 (`GET /v1/patients/me`) and 05.4 (`GET /v1/doctors/search`) both require returning one. **Decided:** `users.first_name`/`users.last_name` (nullable — OTP-only signup collects no name), `doctors.photo_url` (nullable). Name lives on the person (`User`), not duplicated per role, so it's reusable once Patient profile (05.2) is built.
2. **Verification scope = top-level entities only, not branches.** `provider_verification_documents.provider_type` (`ProviderType` enum) is `{DOCTOR, CLINIC, PHARMACY, LAB}` — no branch variants exist in that enum. This is read as confirming the document-review/verify/suspend pipeline (File 11 07.3) targets `Doctor`/`Clinic`/`Pharmacy` only. `ClinicBranch`/`PharmacyBranch.status` are simpler Admin-toggled operational flags with no document requirement — a branch is a location of an already-KYC'd legal entity, not separately vetted. `ProviderVerified` (File 11 Part 03's stated emit) fires only for `DOCTOR`/`CLINIC`/`PHARMACY` verify actions, never for branches.
3. **Document approval and provider verification are independent actions.** Approving a `ProviderVerificationDocument` does not auto-flip the parent provider to `VERIFIED` — no source doc states that coupling, and a reviewer may require multiple documents before verifying. Admin calls `/verify` explicitly, separately.
4. **Admin CRUD surface, no `/admin` URL prefix.** File 11 never namespaces admin routes under `/admin` (e.g. `PATCH /v1/clinic-branches/{id}/appointments` is bare) — authorization is via `@Roles(ADMIN)`, not the URL. Since provider self-service/onboarding UI doesn't exist (File 11 07.1: providers are Admin-provisioned) and the Provider Web Dashboard is out of scope for this phase, the full create/update/verify/suspend surface is Admin-only, no separate provider-facing write path. **Amended by ADR-005 (see Part 34):** update/verify/suspend remain Admin-only exactly as decided here; a separate, narrower authenticated **intake** endpoint was added afterward so a non-Admin user can submit a PENDING application, still requiring the same Admin `verify` step before anything becomes visible.
5. **Doctor/Clinic/Pharmacy creation requires an existing `userId`/no cross-module user provisioning.** Creating a `Doctor` takes `userId` (must already exist). An invalid FK surfaces as Prisma's foreign-key violation (P2003), translated to a domain error — no cross-module call into identity-auth is needed for this validation, so no module boundary is crossed. Provisioning a brand-new `User` for someone who has never authenticated is out of scope.
6. **No `role_membership` is granted when a Doctor/Clinic/Pharmacy record is created.** File 11 07.1's "Admin-approved role_membership" is what lets that person's phone log in *as* that provider (Provider Web Dashboard) — out of scope here. `Doctor.user_id` only anchors identity for display/audit, not login authorization — same category of gap identity-auth's own `verify-otp.use-case.ts`/`refresh-token.use-case.ts` already flag inline ("which membership is active" once a user can have more than one), not resolved here either.
7. **Verification document upload accepts a pre-hosted `fileUrl`, no file upload.** Object storage vendor is `OPEN`/deferred (Part 11 above: "not needed until the phase that requires them"). `fileUrl` is a plain string field — multipart upload is a future Part 19 concern.
8. **No new `Permission` codes for this module.** Every write/verify/suspend action requires only `@Roles(ADMIN)` — File 11 07.3 states verification is "performed only by Admin" with no finer-grained distinction anywhere in File 10/11/this file. `@Permissions()` codes with no documented distinct grantee would be premature.
9. **`@OptionalAuth()` — new shared/core primitive.** File 10's contract for `GET /v1/doctors/search` states "Auth: optional (public search allowed)" — `JwtAuthGuard` previously only supported fully-public (`@Public()`, never decodes a token) or fully-required. Neither lets an Admin token unlock full detail on an otherwise-public route (needed so Admin can review a `PENDING` doctor via the same `GET /v1/doctors/{id}` used for public detail). Added: `src/shared/core/auth/optional-auth.decorator.ts` + a guard branch in `jwt-auth.guard.ts` — if a bearer token is present it's verified and attached; if absent, the request proceeds unauthenticated (never throws). Small, additive, backward-compatible with every existing route.
10. **Search query params extend File 10's documented set with one addition: `q` (free-text).** File 11 Part 22 names `pg_trgm` trigram name/specialty matching as part of the search approach, but File 10's documented param list (`specialty, lat, lng, radiusKm, date, sort, cursor, limit`) has no field to carry a search string. Adding `q` is additive (File 11 Part 04: "additive changes never bump version").
11. **`date` search param is accepted but not yet honored** — filtering to "doctors with availability that day" requires `appointment_slots`, which doesn't exist until Phase 3. Documented explicitly in code, not silently ignored.
12. **`nextAvailableSlot` in search results is always `null`** for the same Phase-3-dependency reason. Response shape matches File 10 exactly; the field just isn't populated yet.
13. **No status-transition state machine for verify/suspend.** `DoctorStatus`/`ProviderStatus` have no documented transition table (unlike `AppointmentStatus`). Verify/suspend set the target status directly regardless of prior state (idempotent-safe — re-verifying an already-`VERIFIED` doctor is a no-op success), guarded only by optimistic locking (`version`) for concurrent-write safety.
14. **No concurrency-race test suite for this phase.** File 11 Part 26 mandates concurrency tests specifically for the appointment-hold and pharmacy-broadcast-accept paths (Part 11's table) — verify/suspend isn't a named concurrency-critical path. Optimistic locking is applied for correctness; no N-simultaneous-requests test is built.
15. **`AuditService` built now, in the `audit` module** (previously just a schema/README stub). File 12 Part 07 requires verification actions to be audit-logged in the same transaction as the state change — this is the first phase that needs it. One `record(tx, params)` method, exported from `AuditModule`, auto-filling `correlation_id` from `RequestContextService`.
16. **Cursor pagination gets one shared helper**, `src/shared/core/pagination/cursor.util.ts` (`encodeCursor`/`decodeCursor`, opaque base64 JSON) — first module needing pagination (File 10 §2.2's base API convention); implemented once so later modules reuse it.
17. **Local Postgres+PostGIS+Redis via Docker for dev.** `docker-compose.yml` was an empty placeholder and no `.env` existed. A real compose file (`postgis/postgis` + `redis`) plus a local `.env` were added so migrations/seed/tests/Swagger can be run and verified without touching a real Neon instance.

---

## PART 33 — Phase 3 (Availability) Decisions

File 11 Part 12 specifies the business behavior (weekday+time-range templates, buffer time, UTC storage via branch `iana_timezone`, rolling-window materialization) and File 10 §2.3 specifies the one consumer-facing contract this phase serves, `GET /v1/doctors/{doctorId}/slots`. Neither doc specifies how a schedule template gets created, or several other implementation gaps — closed here before Phase 3 code was written, mirroring Part 32's process.

1. **Schedule template CRUD is a new, undocumented Admin surface** (no endpoint named in File 11 05.x — the same gap Phase 2 hit for provider CRUD). Decided the same way: full Admin-only CRUD (`@Roles(ADMIN)`, no `/admin` prefix), since provider self-service (a doctor/clinic managing their own schedule) requires the Provider Web Dashboard + a `role_membership` for `DOCTOR`/`CLINIC_STAFF`, both out of scope until that phase.
2. **Route shape:** flat `@Controller('schedule-templates')` (`POST /v1/schedule-templates` with `doctorClinicAffiliationId` in the body, `GET /v1/schedule-templates?affiliationId=`, `PATCH /v1/schedule-templates/{id}`, `DELETE /v1/schedule-templates/{id}`) — mirrors the existing flat `AffiliationsController` (`affiliations/:affiliationId`) rather than nesting under `affiliations/{id}/...`.
3. **Cross-module read path — the first real instance of the pattern `provider-directory`'s own module doc comment predicted.** `ScheduleTemplate`/`AppointmentSlot` belong to `scheduling-appointments`; resolving a `doctorId`+`clinicBranchId` pair to an affiliation, and checking Part 32's visibility chain (doctor/affiliation/branch/clinic), is `provider-directory`'s data. Per Part 05's "no cross-module joins — call through the exported application-layer service" rule: `ProviderDirectoryModule` gets an `exports: []` array for the first time (it previously had none, despite its own doc comment stating scheduling would call through it), exporting exactly two new use-cases and nothing else — `ResolveAffiliationForSchedulingUseCase` (doctorId+clinicBranchId → affiliationId, 404 under the same `isDoctorVisibleViaAffiliation`/`canBypassVisibility` rules `GetDoctorUseCase` already uses) and `ListSchedulableAffiliationsUseCase` (batch visibility filter + branch timezone, used by the generation job). `SchedulingAppointmentsModule` imports `ProviderDirectoryModule` and injects only these two use-cases — never `provider-directory`'s repositories.
4. **Timezone library: `luxon`** (+ `@types/luxon`) — first time this repo needs real IANA-timezone-aware local-time math (converting a template's `"HH:mm"` + branch `iana_timezone` into a correct UTC instant, DST-safe). Added to Part 04's stack table.
5. **`ScheduleTemplate.weekday` uses ISO-8601 numbering (1=Monday…7=Sunday)**, not JS's `Date.getDay()` (0=Sunday) — `luxon`'s own `DateTime.weekday` is already ISO-numbered, so the generation algorithm needs no conversion. Documented explicitly since neither File 10 nor File 11 specifies a convention and the column is a bare `Int`.
6. **`start_time`/`end_time` are `"HH:mm"` 24-hour strings** (the schema types them as plain `String`, not `DateTime` — wall-clock-only, timezone-free until combined with the branch's `iana_timezone` at generation time). Validated via `class-validator @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)`; `endTime` must be lexically (== chronologically, given the zero-padded format) after `startTime`, checked in the use-case as a `BusinessRuleError` (422).
7. **Slot slicing drops a trailing partial slot.** If `(end_time - start_time)` isn't evenly divisible by `slot_duration_minutes + buffer_minutes`, the remainder is dropped rather than generating an undersized slot.
8. **Idempotent, additive-only generation.** `AppointmentSlot` gets `@@unique([doctor_clinic_affiliation_id, start_at])` (was a non-unique `@@index` on the same columns) so a re-run uses `createMany({ skipDuplicates: true })` instead of a pre-query-then-diff. Generation never deletes/cancels a previously-materialized slot: editing or deleting a `ScheduleTemplate` is **not retroactive** — there is intentionally no FK from `AppointmentSlot` back to the template that produced it, so a template change only affects *future* generation runs. This is an accepted limitation of the given schema, not an oversight; slot cancellation logic belongs to Phase 4 regardless.
9. **Rolling window = 30 days** (File 11 Part 12's own "e.g., next 30 days"), added as `SCHEDULING_CONSTANTS.SLOT_GENERATION_WINDOW_DAYS` in `src/shared/config/constants.ts`. Window start = current UTC date (server clock), not per-branch-timezone-adjusted "today" — an accepted simplification.
10. **Generation job placement follows Part 04's own stated example almost verbatim** ("the hold-expiry sweep lives in `scheduling-appointments`, not a generic jobs dumping ground"): a thin `SlotGenerationJob` (`@Cron()`, `infrastructure/slot-generation.job.ts`) lives inside `scheduling-appointments` itself as a normal provider in `SchedulingAppointmentsModule` — **not** added to `WorkerModule` like `OutboxWorker`. It's technically instantiated in the API process too (since `AppModule` is shared), but its `@Cron` metadata is inert there because `ScheduleModule.forRoot()` is only imported by `WorkerModule` — `@nestjs/schedule`'s discovery scans the whole app graph, so registration only actually happens once, in the worker process. The real logic lives in `GenerateSlotsUseCase` (plain injectable, directly callable from tests without waiting on a real cron tick).
**Operational cadence (2026-12-01):** The nightly 01:00 full sweep keeps the rolling horizon and recovers older backlog. A worker-only five-minute sweep looks at distinct affiliations whose templates were created or updated in the past 15 minutes. On worker startup, a one-time recovery sweep also looks back 24 hours to cover schedules saved before a restart or deployment. All sweep methods share an in-process non-overlap guard and use the same visibility and additive-only generation rules. Existing slots, holds, and bookings are not changed. No public GET or template-save request performs generation.

11. **No manual "run now" HTTP trigger endpoint.** Not documented anywhere; tests/verification call `GenerateSlotsUseCase.execute()` directly via Nest's testing module.
12. **Per-affiliation failure isolation, no outbox event.** The job loops per schedulable affiliation and catches/logs individually (mirrors `OutboxWorker.processOne`'s isolation). Slot generation is a system batch job, not a named Part 20 event producer (`AppointmentHeld/Confirmed/...` are the documented Scheduling events, all Phase 4) — no `outbox_events` row, no `AuditService` call (no human actor).
13. **All Admin-mutating schedule-template actions (create/update/delete) call `AuditService.record`** in the same transaction as the write — matches the universal pattern already used by every Phase 2 write use-case.
14. **No overlap validation between templates** (e.g. two rows both covering Monday 9–12 for the same affiliation) — harmless given decision #8's `skipDuplicates`.
15. **`GET /v1/doctors/{doctorId}/slots` is `@OptionalAuth()`**, same pattern as Phase 2's doctor search/detail — an Admin token bypasses the visibility gate, everyone else gets `404` if the doctor/affiliation isn't currently visible (never reveal existence, File 11 07.2).
16. **`from`/`to` query params on the slots endpoint are optional**, defaulting to `[today, today+14days)` when omitted (File 10's own stated cap is "max 14-day window per request"); if both are supplied, reject (`400 INVALID_DATE_RANGE` via the `DomainError` escape hatch) when `to <= from` or the span exceeds 14 days.

---

## PART 34 — Provider Self-Registration Intake (ADR-005)

Not a File 10/11 requirement — a cross-repo contract decision, made after the Flutter frontend was found already calling an invented `POST /v1/provider/registration` with no backend counterpart (`med-super/docs/backend_frontend_parity_matrix.md`). Full context, options considered, and the complete field-by-field mapping live in `docs/decisions/ADR-005-PROVIDER-SELF-REGISTRATION.md` (`MedSuper_Docs_Reorganization/docs/decisions/`) — this entry is a pointer, not a duplicate.

1. **New authenticated (any role), non-Admin intake surface** in `provider-directory`: `POST /provider/registration` creates the same `Clinic`/`Address`/`ClinicBranch`/`Doctor`/`DoctorClinicAffiliation` rows an Admin would, all starting `PENDING`, attributed to the caller (`Doctor.user_id` forced server-side from `@CurrentUser()`, never client-supplied). Does **not** grant any role membership (Part 32 item 6 still holds) and does **not** touch verification/visibility (Part 32 items 2–3 still hold — an Admin must still explicitly `verify`).
2. **`GET /provider/registration/lookups`** proxies the real `Specialty` table into `{id,label}` pairs; returns an empty `cities` array — no cities/regions reference table exists, and this decision does not invent one.
3. **DTO property names are `snake_case`, a deliberate, scoped exception to Part 09's `camelCase` API-layer convention** — matching the request body the frontend already ships (`full_name`, `specialty_label`, `photo_data_uri`, etc.) rather than forcing a frontend rewrite for a contract that was the entire point of this decision to preserve.
4. **Response includes `not_persisted: string[]`.** Several frontend-collected fields (`full_name`, `email`, `degree`, `bio`, `experience_years`, `photo_data_uri`, `documents`, `working_days`) have no home yet (no schema column, no upload flow, or the owning surface — schedule templates, verification documents — stays Admin-only per Parts 32–33). The DTO accepts them (so `forbidNonWhitelisted` doesn't reject the frontend's existing payload) but the use-case never persists them; naming them back in the response keeps this an explicit, visible contract gap instead of a silent drop.
5. **Two fields the frontend does not currently collect are required by the DTO anyway**, because the columns they map to are non-nullable: `license_number` (→ `Doctor.license_number`) and `region_code` (→ `Address.region_code`, since `city`/`city_label` are free text with no region derivation). Submission fails validation until the frontend adds both — not defaulted/fabricated.
6. **`phone` → `ClinicBranch.phone`** is a judgment call, not a confirmed product decision (the doctor's own phone is already known from `User.phone`) — flagged in the ADR for product/frontend confirmation.
17. **No `BLOCKED`-slot / doctor-leave management in this phase.** `SlotStatus` has a `BLOCKED` value but Part 10's Phase 3 description is scoped to "schedule templates + slot generation job" only.

---

## PART 35 — Phase 4 (Appointments) Decisions

File 10 §2.3/§3.5 and File 11 Parts 11/12 specify the hold/confirm/cancel business rules and the concurrency mitigation in real detail — more than Phase 2/3 had. What they leave open is the shape of the `Appointment` row's lifecycle relative to `AppointmentHold`, and how confirm/cancel behave while the Payments module (Phase 5, not yet built) doesn't exist. Closed here before Phase 4 code was written, mirroring Parts 32/33's process. First increment (2026-08-15) implemented items 1–6 and 9 (hold, confirm, hold-expiry reaper, concurrency test — verified against live Docker Postgres, both races proven single-winner). Second increment (2026-08-15) implemented cancel and reschedule — items 7–8 are **revised below** from their original draft (the original item 7 assumed a fee amount was cheaply computable; it wasn't, see the new text) and items 11–12 are new. Third increment (2026-08-15) implements `GET /v1/appointments{,/{id}}` (File 11 05.5) — items 14–17 are new.

1. **`Appointment` rows are created at confirm time, not hold time.** File 10 §2.3's `POST /v1/appointments/hold` response (`{ holdId, slotId, expiresAt, status: "HELD" }`) has no `appointmentId`; confirm's path param is `{holdId}` (not `{appointmentId}`) and its response mints a *new* `appointmentId`. Read together, a hold that's never confirmed (abandoned or reaped) never produces an `Appointment` row at all — only `AppointmentHold` tracks that period. `Appointment.status`'s `HELD`/`EXPIRED` enum values (File 11 Part 12's state diagram) are therefore never produced by this implementation; they exist in the schema for forward-compatibility with the diagram's conceptual model, not because this phase writes them. If a future decision needs an appointment-shaped record during the hold window, that's a new decision, not an assumption made here.
2. **Concurrency mechanism = both layers File 10 §3.5.1 names, not a substitute.** (a) `appointment_slots` gets a conditional `UPDATE ... WHERE id=? AND status='OPEN'` (row-lock-serialized under `READ COMMITTED`, matches the pattern `updateWithOptimisticLock` already uses elsewhere) to flip `OPEN→HELD` — this alone is concurrency-safe for the slot side. (b) The DB-level **partial unique index `appointment_holds(slot_id) WHERE status='ACTIVE'`** is added anyway, exactly as File 10 §3.5.1/File 11 Part 11 specify, since it's the mechanism those docs explicitly hold up as authoritative and the application must "catch that constraint violation," not just rely on the slot-side check. Both run inside the same transaction as the hold insert. Not expressible in `schema.prisma` (Prisma has no filtered/partial `@@unique`) — added via a hand-written migration (Part 35.3) with a schema comment pointing to it, the same gap Part 33 didn't hit because none of its indexes were partial.
3. **Migration `add_appointment_hold_active_partial_unique_index`** — hand-written (not `prisma migrate dev` schema-diff-generated, since the constraint has no schema.prisma representation): `CREATE UNIQUE INDEX ... ON appointment_holds(slot_id) WHERE status = 'ACTIVE'`.
4. **Confirm without a Payments module.** File 11 Part 11's "payment confirmation" row describes `payment_intents.status → CAPTURED` happening in the *same* transaction as `appointments.status → CONFIRMED` — but File 11's own build order (Part 10, "task 7: pay-at-clinic Payment ledger, depends on task 6: appointment hold/confirm/cancel") sequences Payments *after* Appointments, meaning no `PaymentIntent` use-case exists yet to call. **Decided:** Phase 4's `/confirm` accepts `paymentMethod: "PAY_AT_CLINIC" | "ONLINE"` per the documented request shape (forward contract compatibility) but only `PAY_AT_CLINIC` is implemented — it transitions the new `Appointment` straight to `CONFIRMED` with `payment_intent_id` left `null`, no ledger entry written yet. `ONLINE` is rejected with `422 PAYMENT_METHOD_NOT_SUPPORTED` (DEC-001's gateway choice is still open, per File 11 Part 13, so there is nothing to call). Wiring a real `payment_intents` row into this transaction is Phase 5's job, once that module exists — not invented here.
5. **Hold re-check race (File 10 §3.5.3) implemented as an optimistic-lock conditional update on `appointment_holds`, not a raw `SELECT ... FOR UPDATE`.** `UPDATE appointment_holds SET status='CONVERTED', version=version+1 WHERE id=? AND status='ACTIVE' AND expires_at > now() AND version=?` — 0 rows matched means either already expired or already converted (a concurrent confirm), both translated to `410 HOLD_EXPIRED`. This is the same idiom Part 32/33 already established (`updateWithOptimisticLock`) rather than introducing raw row-locking SQL as a one-off for this single call site.
6. **Both `AppointmentHeld` and `AppointmentConfirmed` (File 11 Part 03/18's named events) are emitted via `OutboxService.emit` in the same transaction as their state change.** No consumer exists yet (Notifications is Phase 8) — same accepted quiet-backlog pattern identity-auth already established for `UserRegistered`/`UserLoggedIn`.
7. **`feeApplied` and `refundAmount` both return `0` in this phase — revised from the original draft.** The original draft assumed computing a real `feeApplied` amount was cheap (a `policy_configs` read + arithmetic). It isn't, for two independent reasons neither of which this decision manufactures an answer to: (a) the seeded `CANCELLATION_TIER` policy (`db:seed`) is a single flat `{ feePercent: 10 }`, not the "tiers against `now()` vs `appointment.start_at`" File 11 Part 12 describes — File 10 itself admits (§9, "Business Rules 55%") that "concrete values (exact fee %, exact hour thresholds) are still undefined anywhere," listing exact tiers under "CAN BE DECIDED DURING DEVELOPMENT," not as a blocker; inventing specific hour thresholds here would be exactly the ahead-of-decision fabrication File 12 Part 12 warns against. (b) Converting even the flat percent into a currency amount needs the appointment's `consult_fee`, which lives on `DoctorClinicAffiliation` — `provider-directory`'s table, not exported by either use-case `scheduling-appointments` already imports (`ResolveAffiliationForSchedulingUseCase`/`ListSchedulableAffiliationsUseCase`, Part 33.3, both return only `affiliationId`/`timezone`). Since Phase 4 confirm never captures a real payment either (item 4), there is nothing to refund and no captured amount to discount a fee against yet — building the cross-module consult-fee export and a tier engine now, before Payments exists to make either number consequential, is deferred to Phase 5 as a bundle, not decided piecemeal here. The response still returns both fields (matching File 10 §2.3's contract shape) so the client doesn't need a new decision later to start reading them.
8. **Cancel/reschedule authorization is patient-only in this increment — the "or clinic staff of the associated branch" half of File 10 §2.3's auth line is deferred.** No branch-scoped authorization primitive exists anywhere in this codebase yet (`RbacGuard` only checks `@Roles()`/`@Permissions()` globally, no per-resource branch scope) — building one specifically for this one endpoint, ahead of the Provider Dashboard backend work that will need the same primitive more broadly, repeats the exact premature-architecture mistake File 12 Part 12 warns against. Same category of deferral Part 35's original text already made for the `CLINIC_STAFF` accept/reject/reschedule surface (File 11 05.3) — not a new kind of gap.
9. *(unchanged from the first increment — hold-expiry reaper, already implemented and verified.)*
10. **Reschedule (`POST /v1/appointments/{appointmentId}/reschedule`, `{ newSlotId }`) produces a fresh hold, not an immediately-confirmed new appointment** — atomically, in one transaction: release the old slot (`BOOKED→OPEN`), create a new `AppointmentHold` on `newSlotId` (same partial-unique-index protection as a fresh hold, item 2), and set the old `Appointment.status = RESCHEDULED`. The patient still explicitly calls `/confirm` on the returned `holdId` for the new slot (same 5-minute semantics as a fresh hold) — `rescheduled_from_appointment_id` is populated on the new `Appointment` row at that later confirm step, not at reschedule time, following naturally from item 1 (an `Appointment` row is born at confirm, not before).
11. **`newSlotId` must belong to the same `doctor_clinic_affiliation_id` as the appointment being rescheduled.** Not stated by File 10/11 — a "reschedule" to a different doctor/branch is really a new booking (cancel + hold), not a reschedule; conflating them would let a cancellation-fee-avoidance path exist by mislabeling a new booking as a "reschedule." Enforced as `404 AppointmentSlot` (existence-hiding pattern, consistent with Part 33.15) if the new slot belongs to a different affiliation.
12. **Reschedule's response mirrors hold's shape** (`{ holdId, slotId, expiresAt, status: "HELD" }`) plus `previousAppointmentId` — File 10 doesn't specify a response body for this endpoint. Chosen because that is literally what the call produced (a new hold, decision 10), and it gives the client exactly what it needs to immediately call `/confirm` without a second round-trip to look anything up.
13. **`AppointmentHold.rescheduled_from_appointment_id` (nullable FK to `appointments`, migration `add_appointment_hold_rescheduled_from_appointment`)** — new column, needed because decision 1 puts `Appointment` creation at confirm time, but the reschedule→old-appointment link (decision 10) is only known at reschedule time. The hold is the only thing that exists in between, so it carries the breadcrumb; `ConfirmAppointmentUseCase` reads it off the hold and copies it onto the new `Appointment` row at creation. An ordinary column (unlike item 2's partial index), so it went through `db:migrate:deploy` + `db:generate` after a hand-written migration, not `prisma migrate dev` (refuses to run non-interactively in this environment) — mirrored the existing `appointments.rescheduled_from_appointment_id` self-relation's generated FK shape (`ON DELETE SET NULL ON UPDATE CASCADE`, Prisma's default for an optional relation) rather than guessing.
14. **`GET /v1/appointments` (list) and `GET /v1/appointments/{id}` (detail) are patient-only in this increment**, same deferral as item 8 (cancel/reschedule) and for the identical reason — no branch/doctor-scoped authorization primitive exists yet for the "clinic staff of the associated branch, or the doctor" half of File 10 §2.3's auth line.
15. **List sorts/paginates by the appointment's slot `start_at`, not `created_at`.** Matches the "My Appointments" UX (chronological, upcoming-first) and lets the documented `from`/`to` query filter and the cursor share one sort key, following the shared cursor-pagination helper's established shape (Part 32.16: opaque `(sortValue, id)` cursor, `AppointmentSlot` is the same module's own table so this isn't a cross-module join, Part 33's rule is about crossing module *ownership* lines, not tables within one module).
16. **Detail's "full detail incl. status history" (File 10 §2.3) is interpreted as the fields already on the `Appointment` row** (`status`, `cancelled_by`, `cancelled_reason`, `rescheduled_from_appointment_id`) — there is no separate append-only status-history table or endpoint to reconstruct a fuller timeline from; building one is a new decision, not assumed here. A client that needs the full reschedule chain can follow `rescheduled_from_appointment_id` recursively via repeated detail calls for now.
17. **Response shape for both endpoints** (File 10 marks both "NEW," no body specified): each appointment is `{ appointmentId, status, slotId, startAt, endAt, doctorClinicAffiliationId, cancelledReason, rescheduledFromAppointmentId }`; list wraps that in `{ items: [...], nextCursor }`, matching the cursor-pagination envelope every other list endpoint in this codebase already uses (File 10 §2.2).

---

## PART 36 — Phase 5 (Payments) Decisions

File 10 §5.1/§5.3 and File 11 Part 13 specify the `PaymentIntent` state machine and the pay-at-clinic ledger mechanism in real detail. What they leave open is exactly how a module-boundary-respecting implementation wires pay-at-clinic capture into the *same* transaction as appointment confirm/cancel (File 11 Part 11's concurrency rule), and a few gaps File 10/11 never assign an owner to. Closed here before Phase 5 code was written, mirroring Parts 32/33/35's process. Scope for this increment is pay-at-clinic ledger mechanics only (File 12 Part 10) — no gateway integration (`DEC-001`), no tax line item (`DEC-010`), no tiered/hour-based cancellation windows, no `settlements`/settlement-batch cron (still `OPEN` per Part 07).

1. **No `admin-policy-config` module exists on disk**, even though File 11 Part 03 lists "Admin/Policy Config" as its own conceptual module (owning `policy_configs`). Building one now — with write endpoints, RBAC, Admin CRUD — is out of this phase's scope (nothing in Phase 5 asks for policy *authoring*, only *reading*). Both `payments` (`COMMISSION_RATE`) and `scheduling-appointments`'s cancel flow (`CANCELLATION_TIER`) need read-only `policy_configs` access. **Decided:** a minimal shared reader, `PolicyConfigReader` (`src/shared/kernel/policy-config/`), following the exact `@Global()` shape `OutboxService`/`PrismaService` already use — genuinely cross-cutting infrastructure with no natural domain-module owner yet, not a new cross-module-join violation. If/when a real Admin/Policy Config module with write endpoints is built, this reader becomes its read-path building block, not a throwaway.
2. **`COMMISSION_RATE` seeded as a flat placeholder (`{ ratePercent: 15 }`, region `EG`)** in `src/db/seed.ts`, same pattern and same justification as the existing `CANCELLATION_TIER` seed: File 10 doesn't give an exact commission percentage anywhere, explicitly listing exact fee/rate values under "CAN BE DECIDED DURING DEVELOPMENT" (File 10 §9). Not sourced from any spec number — an engineering placeholder, flagged as such, not a product decision.
3. **Capture and refund/cancellation-adjustment use-cases accept a caller-supplied `Prisma.TransactionClient` instead of opening their own `$transaction`** — the one deliberate deviation from every other exported cross-module use-case in this codebase. Required by File 11 Part 11's concurrency rule: `appointments.status → CONFIRMED` and `payment_intents.status → CAPTURED` must commit in one transaction with one row lock, never two separate commits. The same reasoning extends `GetAffiliationBillingInfoUseCase` (provider-directory) — it also takes `tx` explicitly, unlike its two siblings (`ResolveAffiliationForSchedulingUseCase`/`ListSchedulableAffiliationsUseCase`), because the consult-fee read must happen inside the same transaction that later captures a payment against it.
4. **`Appointment.id` is pre-generated (`randomUUID()`) in `ConfirmAppointmentUseCase` before either the `PaymentIntent` or the `Appointment` row is written.** `payment_intents.payable_id` (polymorphic, not FK-enforced) needs to reference the appointment; `appointments.payment_intent_id` needs to reference the intent — a genuine circular dependency between two rows that don't yet exist. Pre-generating the appointment's primary key (Prisma allows overriding a `@default(uuid())` column with an explicit value on `create`) breaks the cycle without a second `UPDATE` round-trip or a schema change.
5. **Pay-at-clinic capture's `idempotency_key` is `hold:${holdId}`, not a client-supplied `Idempotency-Key` header.** File 10 §5.1 names the header as one of three duplicate-prevention layers, but no endpoint in this codebase reads that header yet — wiring it is a separate, general-purpose piece of work, not invented here as a side effect of Payments. `hold:${holdId}` is safe as the *unique-constraint* value because `ConfirmAppointmentUseCase`'s existing `AppointmentHold.markConverted` optimistic lock already guarantees this code path runs at most once per hold (a retried client call fails earlier, at `410 HOLD_EXPIRED`, never reaching payment capture).
6. **Ledger entry type at capture is `COMMISSION_DEDUCTION`, not `EARNING`.** Pay-at-clinic means the provider physically collects 100% of the consult fee in cash — the platform never holds the money — so the ledger has to record what the provider *owes the platform* (a deduction against a future payout/settlement), not what the platform owes the provider. `EARNING`/`PAYOUT` stay unused until an online-payment or payout-batch phase actually moves money through the platform.
7. **Cancellation refund/fee split is computed in integer cents inside a new framework-free `domain/payment-money.rules.ts`, not `Prisma.Decimal` or a new `decimal.js` dependency.** File 12 Part 05 forbids Prisma imports in `domain/`; no money arithmetic exists anywhere else in this codebase to follow a precedent from. Cents-integer math avoids float-precision risk with zero new dependencies.
8. **Provider-initiated cancellation (`reason: 'PROVIDER_REQUEST'`) always uses `feePercent = 0`, bypassing the `CANCELLATION_TIER` policy read entirely** — File 11 line 475: "Provider-initiated: always full refund, no fee tier applies." No new authorization surface is added to support this (Part 35.8's clinic-staff-cancel deferral is untouched — the endpoint stays patient-only); this only interprets the `reason` enum value the endpoint already accepted, which records *why* a patient is cancelling, one value of which is "the provider asked me to."
9. **Refunds are written as `Refund.status = 'COMPLETED'` immediately, never `REQUESTED`/`PROCESSING`.** Same "no real gateway to wait on" reasoning that already justifies pay-at-clinic's `CREATED → CAPTURED` skipping `AUTHORIZED` (File 10 §5.1's state machine is written for the online-gateway case; pay-at-clinic collapses every intermediate state because there is no external system to await).
10. **`Appointment.payment_intent_id === null` is a valid, handled case in `CancelAppointmentUseCase`**, not an error — appointments confirmed before this change (or any future path that legitimately produces one) fall through to the pre-Phase-5 `refundAmount: 0, feeApplied: 0` behavior rather than throwing.
11. **Settlement-batch aggregation (`settlements` table) is untouched — still OPEN per Part 07.** Nothing in this phase reads or writes a `settlements` table; the `payment_splits`/`provider_ledger_entries` rows this phase writes are exactly the inputs a future settlement-batch job would aggregate, not a schema pre-guess of that job itself.
12. **`ProcessCancellationRefundUseCase` derives the reversed commission amount from the original `ProviderLedgerEntry` row (`entry_type = COMMISSION_DEDUCTION`), not from `PaymentSplit`.** Both tables record the same $ amount at capture time, but only the ledger row already carries `provider_type`/`provider_id`, which the reversal entry needs — reading it from there avoids a second repository/lookup with no added correctness benefit.
13. **`ConfirmAppointmentUseCase`/`CancelAppointmentUseCase`'s `$transaction` calls now pass an explicit `{ timeout: 15000 }`, up from Prisma's 5000ms default.** Both transactions grew by roughly half a dozen sequential round trips (payment-intent create, commission-rate read, capture, two splits, one ledger write — and, on cancel, the mirrored refund/reversal writes), all of which must stay inside the same atomic transaction as the appointment state change (File 11 Part 11 — never two separate commits). Verified empirically: the concurrent-confirm integration test (`appointment-hold-concurrency.integration.spec.ts`) was intermittently failing under the default timeout against this environment's real Postgres round-trip latency, and passed reliably once raised. 15000ms is a generous multiple of the observed worst case, not a tightly-tuned number — revisit if this transaction grows further. **Found again during Phase 6 manual verification:** `VerifyOtpUseCase`'s transaction (Phase 1, predates this pattern) hit the same 5000ms default under this environment's latency (observed 6262ms, `P2028`) and got the identical `{ timeout: 15000 }` fix — this is an environment-latency characteristic, not specific to payments, so any other transaction that starts failing this way should get the same treatment rather than a bespoke workaround.

---

## PART 37 — Phase 6 (Prescriptions) Decisions

File 10 §7.1-7.3 and File 11 Part 09.3/15 specify the prescription state machine, the OCR
"assist-only, never trusted alone" hard rule, and the review-record schema in real detail. What
they leave open — closed here before Phase 6 code was written, mirroring Parts 32/33/35/36's
process — is how a real, already-migrated 6-value `PrescriptionStatus` enum maps onto File 10's
8-state diagram, and several vendor/authorization gaps File 10/11 never assign an owner to.

1. **State-machine reconciliation.** File 10 §7.1's diagram has 8 states
   (`UPLOADED→PROCESSING→QUALITY_CHECK→READY_FOR_REVIEW→UNDER_REVIEW→{ACCEPTED,REJECTED,NEEDS_CLARIFICATION}`).
   The actual, already-migrated `PrescriptionStatus` enum has 6 values: `UPLOADED,
   QUALITY_CHECK_PASSED, QUALITY_CHECK_FAILED, ACCEPTED, REJECTED, CANCELLED` — no
   `PROCESSING`/`READY_FOR_REVIEW`/`UNDER_REVIEW`/`NEEDS_CLARIFICATION` at the `Prescription` row
   level. **Decided:** `NEEDS_CLARIFICATION` lives on `PrescriptionReviewDecision` instead (a
   review-*row* decision, already in the schema) — a `NEEDS_CLARIFICATION` review leaves
   `Prescription.status` unchanged at `QUALITY_CHECK_PASSED` (still awaiting a final decision;
   multiple review rows accumulate as an audit trail, matching File 11 line 381's stated purpose).
   `QUALITY_CHECK_FAILED` is terminal for that row — "patient must re-upload" (File 10's diagram)
   means a new `POST /prescriptions/upload` call, the same "FAILED is terminal, client creates a
   new one" pattern already established for `PaymentIntent` (Part 36). `CANCELLED` exists in the
   enum but no endpoint targets it this phase — left unproduced, same precedent as
   `AppointmentStatus.HELD`/`EXPIRED` (Part 35.1).
2. **No OCR vendor (`DEC-005`), no image-quality vendor (unnamed in any source doc), no object
   storage (`DEC-009`-gated S3) — three separate open/deferred decisions, all given the exact
   treatment `identity-auth` already established for `OtpSenderPort`/`LoggingOtpSender`**: a port
   interface + a stub adapter, never presented as the real thing. `QualityCheckerPort` →
   `PassthroughQualityChecker` (always `PASSED`, logs a dev-only warning). `OcrExtractorPort` →
   `NoOpOcrExtractor` (always returns zero suggestions — matches `DEC-005`'s own text: "MVP
   prescription flow works with manual pharmacist entry if OCR isn't ready"). File storage reuses
   the exact `ProviderVerificationDocument.file_url` pattern (Part 32.7): `UploadPrescriptionDto`
   takes `fileUrls: string[]` (pre-hosted, max 5), not real multipart upload. **Because both stub
   calls are synchronous, zero-latency stand-ins**, quality-check + OCR run inline inside
   `UploadPrescriptionUseCase`'s transaction — no cron job, no `PROCESSING` intermediate status, no
   worker involvement. Building async job infrastructure for a synchronous stub would be the
   premature architecture Part 12 warns against; swapping the DI binding later (as already
   described for `OtpSenderPort`) is what reintroduces real async processing, a future decision.
3. **Pharmacist "license number" has no schema backing.** File 10 line 289 says review requires
   "licensed (license number on their `role_membership` profile)" — but `RoleMembership` has no
   license column, and there's no `pharmacy_staff` entity table the way `Doctor.license_number`
   exists for physicians. **Decided:** an `ACTIVE` `PHARMACY_STAFF` `role_membership` (i.e., passing
   `@Roles(PHARMACY_STAFF)`) is the enforceable proxy for "licensed" — the same trust model already
   implicit everywhere else in this codebase (nothing re-verifies a role grant's real-world basis
   at request time; Admin provisions the membership). Flagged as a known gap, not fabricated schema.
4. **Phase 6/7 sequencing tension.** File 11 05.7 scopes pharmacy-staff read/review access to "only
   once routed to their branch" — but branch routing (`pharmacy_order_broadcasts`) is Phase 7
   (Pharmacy Fulfillment), not built yet, while File 10 line 766 still names Phase 6's exit
   criterion as "a prescription reaches `ACCEPTED` via a real pharmacist review call." **Decided:**
   same deferral shape Part 35.8 already used for clinic-staff branch-scoped appointment access —
   building a branch-scoped authorization primitive now, ahead of the phase that actually needs it
   broadly, is the premature-primitive mistake Part 12 warns against. For Phase 6: any `ACTIVE`
   `PHARMACY_STAFF` member can see/review any `QUALITY_CHECK_PASSED` prescription (open queue,
   unscoped by branch) — tighten once Phase 7 introduces real routing.
5. **`GET /v1/prescriptions` (pharmacy-staff review queue) is not named in File 11's endpoint
   table** (only `POST .../upload` and `GET .../{id}` are documented), but a pharmacist needs some
   way to discover prescriptions to review. **Decided:** add it — cursor-paginated, oldest-first
   (File 10 §7.2's stated queue ordering), filtered server-side to `status='QUALITY_CHECK_PASSED'`.
   Same "undocumented but workflow-necessary, RBAC-gated, no `/admin`-style prefix" precedent
   already used for `GET /provider-verification-documents` (Part 32) and schedule-template CRUD
   (Part 33.1).
6. **Admin's documented PHI-read access (File 11 07.2) requires "every such read is itself
   audit-logged with a mandatory reason code"** — no reason-code-*required* audit variant exists
   anywhere in this codebase (`AuditService.record()`'s `reasonCode` is optional, never enforced).
   Building a new mandatory-reason-code primitive for one call site is out of scope this phase
   (same anti-premature-primitive reasoning as item 4). **Decided:** Admin can still read
   `GET /prescriptions/{id}` (documented auth includes Admin), audited the same way every other
   read-adjacent call in this codebase is — the *mandatory* enforcement is a flagged gap, not
   silently built.
7. **`NEEDS_CLARIFICATION`'s "patient responds" loop (File 10 §7.1) has no endpoint anywhere in
   File 11's contract list.** Not built — a patient sees the `NEEDS_CLARIFICATION` review row via
   `GET /prescriptions/{id}`, but no endpoint exists yet for them to respond to it. Consistent with
   "don't invent an endpoint no doc names."
8. **The OCR-never-trusted-alone rule is enforced by a real DB trigger, not just application-layer
   discipline** — File 12 Part 10 requires this explicitly ("must be enforced by a real DB
   constraint/check"). Postgres `CHECK` constraints can't reference another table, so the mechanism
   is a `BEFORE INSERT OR UPDATE` trigger on `prescription_items`
   (`enforce_prescription_item_drug_code_requires_review`, migration
   `add_prescription_item_drug_code_review_trigger`) that raises an exception if `drug_code` is
   being set with no `prescription_reviews` row yet existing for that prescription — hand-written,
   same reason as the `appointment_holds` partial-unique-index migration (Prisma has no trigger
   support). This is why `ReviewPrescriptionUseCase` must create the `PrescriptionReview` row
   *before* applying any `itemCorrections` in the same transaction — Postgres trigger visibility
   only sees the transaction's own prior writes, so the ordering is load-bearing, not incidental.
   The upload path never sets `drug_code` at all (the OCR stub only populates
   `drug_name_free_text`), so it never touches the trigger. Proven by a dedicated integration test
   that attempts the forbidden write directly against the DB with no use-case in between — the
   whole point of a trigger is that it holds even if a future code path forgets the rule.
9. **The controlled-substance hard block** (File 10 §7.3: "anything involving a controlled
   substance always routes to `UNDER_REVIEW` with a mandatory pharmacist ... stamp") is implemented
   as: if any `itemCorrections` entry maps to a `DrugCatalog` row with `controlled_substance=true`,
   the review request must set `controlledSubstanceConfirmed: true` or the whole review is rejected
   with `422 CONTROLLED_SUBSTANCE_CONFIRMATION_REQUIRED` — checked before the `PrescriptionReview`
   row is even created, so a rejected attempt leaves no partial record.
10. **`itemCorrections` now also creates brand-new items, not only corrects existing ones — found and
    closed while building Phase 7 (Part 39).** As shipped, no code path ever created a `PrescriptionItem`
    with real drug/quantity data: `UploadPrescriptionUseCase` only creates items from OCR suggestions, and
    `NoOpOcrExtractor` always returns zero (item 2 above); `itemCorrections` only ever set `drug_code` on an
    item that already existed, via `findById`-or-`NotFoundError`, and never touched `quantity` at all. So an
    `ACCEPTED` prescription could only ever have zero fulfillable items — directly contradicting `DEC-005`'s
    stated MVP fallback, "manual pharmacist entry" when OCR isn't ready. **Decided:** `ItemCorrectionDto`'s
    `prescriptionItemId` is now optional and `quantity` is now a required field alongside `drugCode` — when
    `prescriptionItemId` is given, `PrescriptionItemRepository.setDrugCodeAndQuantity` corrects that item
    (renamed from `setDrugCode`, now setting both fields in the one optimistic-lock update); when omitted,
    `createReviewed` inserts a new item. Both still run after the `PrescriptionReview` row is created, inside
    the same transaction — the trigger-ordering requirement (item 8 above) applies identically to `INSERT`
    and `UPDATE`, and is unaffected by this change.

---

## PART 38 — Pharmacy Branch Search

No source doc documents a pharmacy-search contract at all — File 10/11 only specify `GET /v1/doctors/search` (File 10 §2.3); the generic "Search (doctor/pharmacy discovery)" row (File 11 Part 22/File 10 §4: Postgres full-text + PostGIS, no Elasticsearch) is the only pharmacy-adjacent text, and it names the *technology*, not a route/param contract. Closed here before this endpoint was written, following the same process Part 32 used for doctor search — this Part is deliberately the pharmacy-search analogue of Part 32 items 9/10/16, reusing its shared infrastructure rather than re-deciding it.

1. **The searchable/browsable unit is the branch, not the pharmacy chain.** `Pharmacy` (the legal/brand entity) carries no address — only `PharmacyBranch` does (`address_id`, `phone`, `iana_timezone`, `delivery_capable`). A patient picking where to send a prescription needs an address to act on, and the same chain can have more than one branch, so `GET /v1/pharmacy-branches/search` queries `pharmacy_branches` directly (joined to its parent `pharmacies` row for display name) rather than returning `Pharmacy` rows with a nested `branches[]` the way the single-record `GetPharmacyUseCase`/`PharmacyWithBranches` detail endpoint does. This is also why the route lives on `PharmacyBranchesController`, not `PharmaciesController` — mirrors how `med-super`'s pharmacy-select flow was revised (2026-08-28) to list/link branches end to end, never a parent "pharmacy" page.
2. **Route + auth: `GET /pharmacy-branches/search`, `@OptionalAuth()`**, declared before `@Get(':branchId')` in the controller (same ordering requirement Part 32 notes for `doctors.controller.ts` — Nest would otherwise try to parse `search` as a `:branchId` UUID and 400 on `ParseUUIDPipe`). No admin-bypass behavior is added for search itself — same as doctor search, visibility is always public-only rows; only single-record detail (`GetPharmacyBranchUseCase`) has an Admin-bypass branch.
3. **Query params: `q, lat, lng, radiusKm, deliveryCapable, sort, cursor, limit`** — `q`/`lat`/`lng`/`radiusKm`/`cursor`/`limit` mirror `DoctorSearchQueryDto` exactly (same validation decorators, same defaults: `radiusKm` 15, `limit` 20/max 50). `specialty` and `date` are dropped (no doctor-shaped equivalent — a pharmacy branch has no specialty or appointment date). `deliveryCapable` (boolean) is new: `PharmacyBranch.delivery_capable` is a real, useful filter (File 11 line 245) with no doctor-search analogue.
3a. **Response `address` includes `geoLat`/`geoLng`** (nullable, from `addresses.geo_lat/geo_lng`) even though the corresponding fields aren't part of the query params — the Flutter pharmacy-select map view needs coordinates to plot a pin per result, the same way the branch-detail endpoint's raw `address` object already exposes them.
4. **Sort whitelist is `distance:asc | name:asc`, not `distance:asc | rating:desc | price:asc`.** `PharmacyBranch`/`Pharmacy` have no `rating_avg`/`rating_count` (those columns exist only on `Doctor`) and no `consult_fee`/`currency` equivalent — there is nothing to back a `rating:desc` or `price:asc` sort. Default is `distance:asc` when `lat`/`lng` are given, else `name:asc` (sorts by `pharmacies.brand_name`) — the same "location present → distance, else the next most meaningful column" logic Part 32 used, substituting `brand_name` for `rating_avg` since that's this table's most meaningful non-geo column.
5. **Visibility is 2-hop (`pharmacy_branches → pharmacies`), hardcoded into the search CTE's `WHERE`, not routed through `provider-visibility.rules.ts`.** `p.status = 'VERIFIED' AND p.deleted_at IS NULL AND pb.status = 'VERIFIED'` is the direct SQL equivalent of `isProviderEntityVisible`/`isBranchVisible` — doctor search does the same thing for its own (4-hop, affiliation-mediated) visibility chain rather than calling the shared rule functions, which exist for single-record detail's Admin-bypass check, not search. No new domain-rule code was added or needed.
6. **Reuses existing shared infrastructure as-is, not reinvented:** `@OptionalAuth()` (Part 32.9), `src/shared/core/pagination/cursor.util.ts`'s `encodeCursor`/`decodeCursor` (Part 32.16) with an opaque `{ v: sortValue, b: branchId }` payload (branch id as the tiebreaker, since there's no affiliation row to key off like doctor search's `{ v, a }`).
7. **Free-text `q` matches only `pharmacies.brand_name`** via `pg_trgm` `similarity(...) > 0.2` (same threshold doctor search uses) — no `legal_name`/address match, since brand name is what a patient actually recognizes and searches by.

---

## PART 39 — Phase 7 (Pharmacy Fulfillment) Decisions

File 11 Part 14 (state machine), Part 09.3 (`pharmacy_order_broadcasts`/`substitutions` schema), and Part 07.2
(masked-vs-full prescription access) specify Pharmacy Fulfillment in real detail; File 10 Part 3.5/6/7/8.1 and
line 275/276/314/375 add the broadcast/substitution/refund product intent. What follows is closed here, before
any Phase 7 code is written, mirroring Parts 32/33/35/36/37/38's process — this pass is decisions + a module
shell only (File 12 Part 10's Phase 7 checklist item), not an implementation; see item 10.

1. **No enum-reconciliation gap, unlike Phase 6.** `PharmacyOrderStatus`, `BroadcastResponse`,
   `PharmacyOrderItemStatus`, and `SubstitutionDecision` (`prisma/schema/shared.prisma`) already match File 11
   Part 14's state diagram and Part 09.3's substitution/broadcast description exactly — ten `PharmacyOrderStatus`
   values, `TIMEOUT` already present on `BroadcastResponse`. Stated explicitly so a future implementation pass
   doesn't re-spend the effort Part 37.1 needed to reconcile Prescription's enum against File 10's diagram.
2. **Broadcast targeting reuses `SearchPharmacyBranchesUseCase` (Part 38), not a new query.** Order creation will
   call provider-directory's existing branch-search use-case — once exported from `ProviderDirectoryModule`,
   which does not yet export it — with the relevant location and default radius, sorted `distance:asc`, taking
   the top N verified branches as broadcast targets (N is a new named constant, registered in Part 08's registry
   when written, not a bare literal). `DEC-002` (Maps/geocoding vendor, still `Open`) is not a blocker: distance
   search already runs on stored `addresses.geo_lat/geo_lng` via PostGIS, the same reasoning Part 38 item 1
   already established for pharmacy-branch search itself.
3. **Prescriptions needs a new tx-scoped export it does not have today.** `PrescriptionsModule` currently exports
   nothing (`src/modules/prescriptions/prescriptions.module.ts`). Order creation needs to read an `ACCEPTED`
   prescription's items (`drug_code`, `quantity`) inside its own transaction to build `PharmacyOrderItem` rows —
   the existing `GetPrescriptionUseCase` is HTTP-shaped (takes an `actor: AccessTokenPayload`, does its own
   owner/staff masking, opens no `tx`) and is the wrong tool for an internal cross-module read. **Decided:** a
   new, narrowly-scoped, tx-parameterized read use-case will be added to Prescriptions' exports when order
   creation is implemented — the exact shape `GetAffiliationBillingInfoUseCase` already established (Part 36.3)
   for the same "another module needs a transactional internal read" problem. Not built in this pass.
4. **Broadcast timeout is a new `policy_configs`-tunable duration plus a worker cron, not a DB-level expiry.**
   Follows `HoldExpiryJob`/`ExpireHoldsUseCase`'s exact shape (Part 33/35.9): a future `BroadcastExpiryJob`
   (`@Cron`, worker-process-only, registered the same way in whatever module owns it) sweeps unanswered
   `pharmacy_order_broadcasts` rows past their TTL and sets `response = TIMEOUT`. The accept-side concurrency
   guarantee is unrelated and needs no new migration: it is the plain optimistic-lock update File 11 line 456
   already specifies — `UPDATE pharmacy_orders SET pharmacy_branch_id=?, version=version+1 WHERE id=? AND
   version=? AND pharmacy_branch_id IS NULL` — unlike appointment holds, which needed a partial unique index
   because multiple *simultaneous* holds must be impossible; multiple simultaneous *broadcasts* on one order are
   the expected, normal state.
5. **Branch-scoped pharmacy-staff authorization will be a contained repository lookup inside pharmacy-fulfillment,
   not a JWT-claims or shared-`Guard` change.** `AccessTokenPayload` (`src/shared/core/auth/jwt-payload.interface.ts`)
   carries `sub`/`roleMembershipId`/`roleCode`/`contextType`/`permissions` — no `contextId` — so there is no
   existing primitive for "which branch does this staff member belong to," the identical gap CLAUDE.md and Part
   35.8 already flag as blocking clinic-staff appointment access. Two shapes were considered: (a) add `contextId`
   to the token claims and teach `RbacGuard` to compare it against the resource, which would also unblock Part
   35.8's gap; (b) a one-line `role_memberships` lookup by `context_id` inside pharmacy-fulfillment's own
   use-case/domain-rule code, scoped to this module only. **Decided: (b) for now** — the same anti-premature-
   primitive reasoning Part 37.4 already used for Phase 6's own deferred branch-scoping. Two modules independently
   needing the same shape of check is a real signal, but still only two data points; centralize it into a shared
   primitive if a third module needs it, rather than guessing the right shared abstraction from two call sites.
6. **`OUT_FOR_DELIVERY` stays unreachable this phase.** Reaching it requires creating a `delivery_orders` row
   (File 11 Part 17), and Delivery is Phase 9, unbuilt. Same precedent as `AppointmentStatus.HELD`/`EXPIRED`
   (Part 35.1) and `PrescriptionStatus.CANCELLED` (Part 37.1): the enum value exists for forward-compatibility,
   no code path produces it yet. Whether `fulfillment_type = DELIVERY` orders are rejected outright at creation
   or simply get stuck at `PREPARING` until Phase 9 ships is left to the implementation pass, not decided here.
7. **Payment capture reuses `CapturePayAtClinicPaymentUseCase` (`payments` module) as-is — no pharmacy-specific
   clone.** It already takes `payableType`/`payableId`/`providerType`/`providerId` as plain input fields, and
   `PayableType.PHARMACY_ORDER`/`ProviderType.PHARMACY` already exist in `shared.prisma`'s enums — Phase 7's
   `ACCEPTED → PAID` transition calls it exactly the way `ConfirmAppointmentUseCase` does today, inside its own
   transaction. The use-case's name staying appointment-flavored despite serving two modules is a cosmetic
   question for whoever implements this transition, not a blocker.
8. **Partial refund on substitution-driven price reduction needs a new payments-module sibling to
   `ProcessCancellationRefundUseCase`.** File 10 line 375 states this is "a realistic MVP scenario, not an edge
   case to defer" — a patient approving a cheaper substitution after capture must trigger a real partial refund.
   Not designed in detail here (the exact split/reversal math belongs with whoever implements the substitution-
   approval transition); flagged as required scope for that pass, following the existing tx-scoped-use-case shape.
9. **`DEC-016` (controlled-substance policy) tension is inherited, not re-litigated.** File 10's suggested MVP
   default is a hard block on controlled substances anywhere in the patient-uploaded flow; Phase 6 already
   shipped a confirm-and-allow path instead (Part 37.9: `controlledSubstanceConfirmed` flag). **Decided:**
   Pharmacy Fulfillment dispenses whatever Phase 6's review already accepted — it does not add a second, stricter
   check that would silently contradict behavior already shipped. This is a flagged product/legal gap (`DEC-016`
   remains `Open`), not something engineering resolves by fiat in this module.
10. **This pass is decisions + a module shell only — no business logic.** `PharmacyFulfillmentModule` is created
    empty and is *not* registered in `AppModule` yet (nothing to wire). Order creation + broadcast fan-out,
    broadcast accept/decline + its concurrency test, substitution propose/approve/reject, payment-capture wiring,
    the timeout job, and branch-scoped RBAC are each their own follow-up pass — matching how Phase 4
    (hold → confirm → cancel → reschedule) and Phase 5 were themselves built incrementally rather than as one
    commit, and avoiding this codebase's own "no half-finished implementations" rule (File 12 Part 12) by never
    landing a placeholder controller/use-case with an empty body.
11. **Broadcast accept/decline route shape (added once this slice was actually built): `POST
    /v1/pharmacy-orders/{orderId}/accept` and `.../decline`, no `branchId` anywhere in the URL or body.** File 11
    05.8 doesn't name either endpoint — it only documents `POST .../quote`, `POST .../approve` (patient-side),
    `GET .../{orderId}`, and `GET /pharmacy-branches/{branchId}/orders` (the still-unbuilt pharmacy inbox listing,
    a separate future pass) — same "undocumented but workflow-necessary" situation Part 37.5 already precedented
    for the prescriptions review queue. The branch is resolved server-side from the caller's own `PHARMACY_STAFF`
    role membership rather than taken as a request parameter — a staff member can only ever accept/decline as
    their own branch, never one they specify, closing off an obvious spoof vector a `branchId` parameter would
    otherwise open.
12. **Item 5's branch-scoping primitive is now built for real, as `identity-auth`'s `GetActiveRoleMembershipUseCase(userId,
    contextType)`.** Generic and `contextType`-parameterized rather than pharmacy-specific, and exported from
    `identity-auth` (the module that actually owns `role_memberships`, per File 12 Part 05 — pharmacy-fulfillment
    cannot query that table directly) — the same primitive Part 35.8 already identified as the missing piece for
    clinic-staff appointment access, now available for that gap to reuse without duplicating it, though wiring
    that up is out of scope here.
13. **First-accept-wins is two independent conditional updates, not one.** `PharmacyOrderRepository.claimForBranch`
    (`UPDATE pharmacy_orders SET pharmacy_branch_id=?, status='UNDER_REVIEW', version=version+1 WHERE id=? AND
    version=? AND pharmacy_branch_id IS NULL` — File 11 line 456, verbatim) is the actual race; separately,
    `PharmacyOrderBroadcastRepository.markResponded` (`WHERE id=? AND response IS NULL`) guards against the same
    branch double-processing its own broadcast row (e.g. a double-tap), an unrelated but analogous race. On a lost
    order-claim race, the losing branch's own broadcast row is deliberately left untouched (not marked
    `DECLINED`) — File 11 line 456's stated "no additional signal needed, losing pharmacy simply sees the order
    disappear from their queue." Neither repository method throws on a 0-row result — both return a plain
    boolean, and the calling use-case decides which domain error it means (`ORDER_ALREADY_CLAIMED` vs
    `BROADCAST_ALREADY_RESPONDED`), the exact same division of responsibility `AppointmentSlotRepository.markHeld`
    /`CreateHoldUseCase` already established for the appointment-hold race (Part 35.2).
14. **`/quote`'s response can only ever be `ACCEPTED`/`SUBSTITUTION_PROPOSED` — File 10 line 194 names no third
    value.** So the "pharmacist rejects the whole order outright" transition (`UNDER_REVIEW --> REJECTED`, File 11
    Part 14) has no path through this endpoint; submitting a quote where every item is `UNAVAILABLE` is instead a
    `422 NO_ITEMS_AVAILABLE` business-rule error. Same "left unproduced" precedent already used for other diagram
    states with no documented trigger (`AppointmentStatus.HELD`/`EXPIRED`, Part 35.1).
15. **`estimatedReadyMinutes` (present in File 10 line 193's request example) is not accepted by
    `SubmitPharmacyOrderQuoteDto`.** No column exists anywhere in `prisma/schema/pharmacy.prisma` to persist it,
    and adding one is a schema decision (Part 12: "don't invent a migration inline") that belongs to whoever
    actually needs to surface an ETA to the patient — silently accepting-and-discarding the field would be worse
    than not accepting it at all. Flagged here as a documented-but-unbuilt piece of the contract, not a silent gap.
16. **`totalPrice`'s `currency` in the `/quote` response reuses `PROVIDER_REGISTRATION_CONSTANTS.DEFAULT_CURRENCY`
    (`'EGP'`), not a new per-row column.** `PharmacyOrderItem.unit_price` has no paired currency column — this is
    the same single-currency-region MVP assumption `payments` already relies on (File 12 Part 36's "single
    currency per region"), reused rather than re-decided.
17. **Building a `Substitution.original_drug_code` needed one more `prescriptions` export,
    `GetPrescriptionItemDrugCodesUseCase`, alongside a new `GetDrugCatalogControlledStatusUseCase` for the
    pharmacy-side controlled-substance re-check (File 10 line 541 — a separate confirmation from Phase 6's
    review-time one, Part 37.9, tied to the *dispensing* branch's own license proxy).** `PharmacyOrderItem` has no
    `drug_code`/controlled-substance data of its own, only the `prescription_item_id` FK, and both `drug_catalog`
    and `prescription_items` are owned by `prescriptions` (File 12 Part 05) — neither can be queried directly.
    Both exports are plain lookups with no ownership/status validation, unlike `GetAcceptedPrescriptionForOrderUseCase`
    — the caller already legitimately owns these ids via its own rows, so there's no authorization boundary to
    enforce here, only a table-ownership one.
18. **Patient `approve` (File 10 line 205) is not built this pass — a deliberate scope decision, not an
    oversight.** File 10 Part 8.1 states approval and `payment_intents` creation are "the same moment, not
    decoupled," so a real `approve` endpoint needs the payment-capture wiring (Part 39.7) to exist first; building
    a payment-free stand-in now would ship behavior that contradicts the documented rule. The payment-independent
    half of the patient's decision — **reject** — has no such dependency and is built this pass
    (`RejectPharmacyOrderSubstitutionUseCase`, `SUBSTITUTION_PROPOSED --> REJECTED`).
19. **`GET /v1/pharmacy-orders/{orderId}` (File 11 05.8, documented but unbuilt until now) is built this pass**,
    not deferred — without it a patient has no way to see a proposed substitution before deciding whether to
    reject it, making `reject` unusable in practice. Completing already-specified surface area directly needed by
    what's being built, not new invented scope. No Admin bypass, unlike `GetPrescriptionUseCase`'s equivalent —
    File 11 05.8 names only "owning patient or the assigned pharmacy branch staff."
20. **`approve` is now built (item 18's deferral resolved) — `ApprovePharmacyOrderUseCase` reuses
    `CapturePayAtClinicPaymentUseCase` exactly as Part 39.7 anticipated, no pharmacy-specific clone.** Both
    state-diagram hops (`SUBSTITUTION_PROPOSED --> ACCEPTED`, `ACCEPTED --> PAID`) happen inside the one
    transaction this call opens — approving pending substitutions (when present) and capturing payment are not
    separately observable states, matching File 10 Part 8.1's "same moment" framing literally, not just at the
    API-contract level.
21. **`providerId` for the pharmacy-order payment capture is the pharmacy *branch* id, not the parent `Pharmacy`
    entity — a documented assumption, not an existing precedent.** `ConfirmAppointmentUseCase` sets `providerId`
    to `Doctor.id` (the person/legal earner) for `ProviderType.DOCTOR`; nothing in this codebase has yet captured
    a `ProviderType.CLINIC` payment to say what a *branch-having* provider type should use. **Decided:** the branch
    — the operationally-distinct, address-having unit that actually won the broadcast and submitted the quote —
    mirroring the role `ClinicBranch` plays in appointments' own affiliation model (an affiliation is scoped to a
    branch, not the parent `Clinic`). Revisit if a real `ProviderType.CLINIC` capture is ever built and picks
    differently.
22. **`computeOrderTotal` (`domain/pharmacy-order-quote.rules.ts`) is now shared between the quote response's
    `totalPrice` and the actual payment-capture amount** — both must derive the charge from the same persisted
    `PharmacyOrderItem` rows the same way, or a future edit to one could silently undercharge or overcharge
    relative to what the patient was quoted.
23. **File 10 line 375's "partial refund on substitution reduces order total after capture" scenario has no
    trigger point in the modeled flow and is not built.** Substitution resolution always happens *before* capture
    (item 20) — the amount captured already reflects any substitution's price change from the start, and MVP is
    explicitly single-round (Part 09.3: no renegotiation after the pharmacist's one quote). A refund scenario would
    require a *second* substitution round discovered after `PAID` (e.g. an item goes out of stock during
    `PREPARING`), which is new state-machine surface no source doc specifies — flagged as a real gap for whoever
    eventually needs post-capture order modification, not speculatively built against an unmodeled scenario.

## PART 40 — Pharmacy Console Contract Reconciliation (2026-08-29)

`medsuper-pharmacy-dashboard` (the Next.js pharmacy-staff console, ADR-006) was built end-to-end against its
own, never-agreed contract (`docs/PROPOSED_CONTRACT.md` in that repo) while Part 39 built the real backend
against File 10 §2.3's item-by-item contract, in parallel, with neither side checked against the other until
this pass. Reconciling them found the two genuinely incompatible at the product level, not just the wire level
— closed here, per the same "add the decision to File 12 first" rule (Part 12) that governs any divergence from
an already-closed decision (items 14–16 below, specifically).

1. **Item 14–16's item-by-item quote contract is reopened and replaced with a flat one — a deliberate
   product-priority call, not an oversight.** The dashboard's "this console holds no drug data" design (its own
   `docs/PROPOSED_CONTRACT.md` §0) is incompatible with a `unitPrice`-per-`PharmacyOrderItem` contract: pricing
   an item requires knowing what it is, which is exactly the data this console was designed to never hold.
   **Decided: the backend accepts what the console already sends** — `{ totalPrice, estimatedReadyMinutes, note }`
   on `SubmitPharmacyOrderQuoteDto`, one total instead of per-item ones. New `pharmacy_orders` columns
   (`total_price`, `currency`, `estimated_ready_minutes`, `staff_note`, `quoted_at`) replace reading
   `computeOrderTotal` off `PharmacyOrderItem` rows for both the quote response and `approve`'s payment-capture
   amount (item 22's shared-derivation guarantee now holds between the order row and the capture call instead of
   between the item rows and both). `PharmacyOrderItem.status`/`unit_price` are left in place, unwritten by this
   flow — the same "unreachable but present" precedent as `AppointmentStatus.HELD` (Part 35.1).
2. **`SUBSTITUTION_PROPOSED` is now unreachable through this module, full stop — not just through this console.**
   This module is the only caller of `SubmitPharmacyOrderQuoteUseCase` in the whole system (ADR-006: no other
   pharmacy-staff surface exists), so removing the per-item substitution path from the quote use-case makes the
   status genuinely unreachable everywhere, not just from one client. Kept in `shared.prisma` regardless — same
   forward-compat reasoning as `PrescriptionStatus.CANCELLED` (Part 37.1). `RejectPharmacyOrderSubstitutionUseCase`
   (patient-initiated, `SUBSTITUTION_PROPOSED --> REJECTED`) is correspondingly dead code in practice but left
   registered and callable, not deleted — it's still correct given the state it names, there's just no way to
   reach that state through this console any more.
3. **The dashboard's UI never had a separate "accept this broadcast" step — quoting and rejecting now fold the
   accept/decline decision in.** `SubmitPharmacyOrderQuoteUseCase`, given an unclaimed order, claims it first
   (the exact `PharmacyOrderRepository.claimForBranch` conditional update item 13 already specifies) before
   quoting, inside the same transaction — the `RECEIVED --> UNDER_REVIEW` hop is real but never separately
   observable, the same "not decoupled" framing File 10 Part 8.1 already established for `approve`'s two hops
   (item 20). `RejectPharmacyOrderUseCase` mirrors this: given an unresponded broadcast, it declines it (item 13's
   `markResponded`) rather than rejecting a claimed order. Keyed off the *broadcast row's* own state, not the
   order's current claim, so a branch that never got around to responding can still decline even after another
   branch won the race — same behavior the original `DeclinePharmacyOrderBroadcastUseCase` always had.
   `AcceptPharmacyOrderBroadcastUseCase`/`DeclinePharmacyOrderBroadcastUseCase` and their routes (item 11) remain
   exactly as built — valid, separately-callable primitives, simply unused by this particular console.
4. **`RejectPharmacyOrderUseCase` (new) also accepts `ACCEPTED`, not only `UNDER_REVIEW`** — the dashboard's own
   `REJECTABLE` set already allowed staff to pull back an already-quoted order (e.g. an unresponsive patient), a
   real operational need item 14's original "reject only reaches `REJECTED` via `NO_ITEMS_AVAILABLE`" framing
   never had to consider.
5. **New `FulfillPharmacyOrderUseCase`/`CompletePharmacyOrderUseCase`, closing a real gap item 6 flagged but never
   resolved.** `PAID --> READY_FOR_PICKUP`/`OUT_FOR_DELIVERY` and `--> FULFILLED` had no endpoint at all before
   this pass — the state-diagram hops existed in `shared.prisma` but no code path produced them. Built now because
   the console genuinely needs *some* way to close an order; `DELIVERED` was still declined (item 6's own
   reasoning stands unchanged) — `complete` accepts `OUT_FOR_DELIVERY` directly, taking the dashboard's own
   documented fallback for that scenario. This does **not** mean Delivery (Phase 9) shipped — no courier
   assignment/tracking exists, only the status flag.
6. **New `ListPharmacyOrdersUseCase` (`GET /pharmacy-orders`), the queue listing item 11 named as a future pass
   and never built.** Placed at `GET /pharmacy-orders` rather than the `GET /pharmacy-branches/{branchId}/orders`
   File 11 05.8 named — no `branchId` in the URL, matching this controller's own "branch resolved server-side"
   convention every other route here already uses, and exactly what the console already called. Returns a
   patient's own orders, or — for `PHARMACY_STAFF` — orders the caller's branch has claimed *plus* orders
   currently broadcast to it with no response yet (`PharmacyOrderRepository.findForBranch`, a Prisma `OR` across
   the `pharmacy_branch_id` column and the `broadcasts` relation — no query for this "claimed-or-incoming" set
   existed anywhere before). Each row is enriched to the same shape `GET .../{orderId}` returns (patient/
   prescription projections, flat quote) via a new shared `pharmacy-order-detail.mapper.ts` — an accepted N+1 (one
   extra patient + prescription lookup per row) for an MVP staff console, not a performance target.
7. **New cross-module exports this pass needed and didn't have: `identity-auth`'s `GetUserSummaryUseCase`
   (plain `id -> {firstName, lastName, phoneMasked}` lookup) and `prescriptions`' `GetPrescriptionSummaryUseCase`
   (plain tx-scoped prescription+images read).** Both follow the same "plain lookup, no ownership check — the
   caller already legitimately owns this id via its own rows" shape `GetPrescriptionItemDrugCodesUseCase` (item
   17) already established. Phone masking has no prior art anywhere in this codebase to reuse; `GetUserSummaryUseCase`
   introduces the first one (last 3 digits visible) rather than inventing a second convention if a real
   requirement for a different mask shape shows up later.
8. **`PharmacyOrder.notes` (upload-time patient instruction, `UploadPrescriptionUseCase`'s DTO) is still not
   persisted anywhere — a pre-existing gap, not something this pass introduced or closed.** The dashboard's
   `patientNote` field is documented as always `null` in live mode until a future pass adds a column, the same
   `not_persisted[]` precedent ADR-005 already established for accepted-but-discarded fields.
9. **The patient-notification log and audit-trail feed (`medsuper-pharmacy-dashboard`'s
   `docs/PROPOSED_CONTRACT.md` §3/§6) are explicitly out of scope for this pass and remain mock-only.** Both need
   a real product decision (a notification channel for the former, DEC-003 still open; an audit-store read-API
   design for the latter) this reconciliation pass deliberately did not make unilaterally — silently inventing
   either would be exactly the kind of gap-filling File 12 Part 12 already warns against.

## PART 41 — Pharmacy Console Integration Audit & Hardening (2026-08-29)

Senior-level end-to-end audit of the Part 40 reconciliation, treating backend + dashboard as one system: workflow
reconstruction, contract cross-check (every field, both directions), authorization/IDOR review, concurrency review,
and a mock-vs-live parity check. Confirmed correct and unchanged: branch scoping (every use-case resolves
`branchId` server-side from `GetActiveRoleMembershipUseCase`, never from a client-supplied id — no IDOR found),
optimistic-lock/first-accept-wins concurrency (`updateWithOptimisticLock` / `claimForBranch` / `markResponded`
conditional updates), the error envelope, and the notifications/audit mock isolation (§11 of the audit brief —
both surfaces correctly report a 501/error in live mode rather than faking success). Two real gaps found and
fixed:

1. **`pharmacy_orders`/`pharmacy_order_broadcasts` had no index beyond their primary key** — the 20260829120000
   migration only added columns. `PharmacyOrderRepository.findForPatient`/`findForBranch` (Part 40 item 6) filter
   on `patient_id`/`pharmacy_branch_id` (+ optional `status`) and would run full sequential scans as the tables
   grow, the identical gap `20260819120000_add_appointment_patient_id_status_index` already fixed once for
   `appointments`. `findByOrderAndBranch` also went from an occasional lookup to a hot path this pass — Part 40
   item 3 means `quote`/`reject` call it on every single request now, not just `accept`/`decline`. Fixed in
   `20260829130000_add_pharmacy_order_queue_indexes`: `pharmacy_orders(patient_id, status)`,
   `pharmacy_orders(pharmacy_branch_id, status)`, `pharmacy_order_broadcasts(pharmacy_order_id, pharmacy_branch_id)`,
   `pharmacy_order_broadcasts(pharmacy_branch_id, response)`. Not deployed (`db:migrate:deploy` still requires an
   explicit decision to run against a real database — unchanged from Part 40's own scope limit).
2. **Test coverage gap on the two newest use-cases**: `fulfill-pharmacy-order.use-case.spec.ts` and
   `complete-pharmacy-order.use-case.spec.ts` covered the happy paths and the one business-rule rejection each, but
   neither had a wrong-branch (IDOR) case, a no-membership 403, or an optimistic-lock-conflict propagation case —
   coverage every other mutating use-case in this module already had. Added (4 cases each, 300/300 unit tests now
   passing, up from 292).

**Pre-existing gaps noted, not fixed this pass** (real, but not introduced or intensified by this pass, so left
alone per the "don't modify unrelated modules" rule): `pharmacy_orders.prescription_id` (hit by
`findLatestByPrescriptionId` on every order-creation call) and `pharmacy_order_items.pharmacy_order_id` (hit by
`findByOrderId` on every quote) are likewise unindexed — both predate Part 39, not something this reconciliation
touched.

**Frontend — mock/live parity fixes** (`medsuper-pharmacy-dashboard`, mirrored in that repo's own docs):
`order-detail-pane.tsx`'s `REJECTABLE` set and `mock-service.ts`'s `assertTerminalMutable` both still listed
`SUBSTITUTION_PROPOSED` as reject-able — dead per item 2 above (unreachable through this console, and the real
`RejectPharmacyOrderUseCase` 422s a reject attempt against it), so the button/mock both promised an action the
live backend would refuse. `mock-service.ts`'s `fulfillOrder` also accepted `ACCEPTED`, which the real
`assertOrderIsPaid` never does (`fulfill` requires exactly `PAID`) — the UI's own `readyable` gate already never
exposed this path, so it was latent, not reachable through normal use, but still a live/mock divergence per §10 of
the audit brief. All three now match the backend exactly.

**Verification**: backend `db:generate` ✅, `build` ✅, `lint` ✅ (0 errors, 1 pre-existing unrelated warning),
`test` — 300/300 unit tests ✅, the same 5 pre-existing `*.integration.spec.ts` suites (`doctor-search.repository`,
`prescription-drug-code-trigger`, `pharmacy-order-broadcast-concurrency`, `appointment-slot.repository`,
`appointment-hold-concurrency`) fail for lack of a local Postgres — environment limitation, not a regression, same
failure set as before this pass. Dashboard: `tsc --noEmit` ✅, `lint` ✅, `next build` ✅. No browser/E2E
click-through — still the user's explicit "code + automated tests only" choice from the original reconciliation

## PART 42 — Real-Postgres Production-Readiness Gate & Real-Auth Bridge (2026-08-29)

Follow-up to Part 41, this time against a real disposable local Postgres (docker-compose, user-approved) instead of
mocks — proved several things Part 41 could only reason about statically, found one real bug that unit-test mocks
had hidden, and (mid-session, on the user's explicit direction — "no mock mode, real user/password, real
experience") built the auth bridge this dashboard never had.

1. **Real-Postgres verification, not just unit tests.** `20260829130000_add_pharmacy_order_queue_indexes` and the
   flat-quote migration both apply cleanly (`prisma migrate deploy`); all 4 new indexes are physically present and
   structurally usable (confirmed via `EXPLAIN` with `enable_seqscan=off` — the fixture tables are too small for the
   planner to prefer them unforced, expected). New
   `pharmacy-fulfillment/infrastructure/pharmacy-order-workflow.integration.spec.ts` (17 cases, real DI, real
   transactions, no mocks) proves the full workflow, 5 concurrency races (including two genuinely parallel raw HTTP
   requests, not just parallel in-process calls), 3 IDOR cross-branch cases, and money precision at 4 boundary
   amounts — all against real Postgres. Full suite: 330/332 passing; the 2 remaining failures
   (`doctor-search.repository.integration.spec.ts`, missing `CREATE EXTENSION postgis`) are provider-directory,
   unrelated, environment-only.
2. **Real bug found that mocks had hidden: `Prisma.Decimal.toString()` strips trailing zeros
   (`Decimal('120.00').toString() === '120'`); `.toFixed(2)` doesn't.** `pharmacy-order-detail.mapper.ts`'s
   `quote.totalPrice` and `approve-pharmacy-order.use-case.ts`'s `totalAmount` both used `.toString()` — silently
   correct for prices like `'150.00'` in every unit test (which mock `total_price` as `{ toString: () => '225.00' }`,
   a shape no real `Decimal` has) but wrong the instant a real quote landed on Postgres with a trailing zero — which
   is most quotes. Fixed to `.toFixed(2)` on both; both spec files' mocks now implement `toFixed` too (not just
   `toString`), closing the exact gap that let this through. The dashboard's `http-service.ts` had a matching gap on
   the read side: `getOrder`/`listOrders` cast the raw response straight to `PharmacyOrder` with no adapter mapping
   (every mutation already converted `quote.totalPrice` string→number; these two didn't) — `order.quote.totalPrice`
   held a string at runtime despite the type saying `number`, and `.toFixed(2)` on a string throws. Fixed with a
   `toPharmacyOrder()` mapper mirroring `submitQuote`'s existing conversion. Found and confirmed via real HTTP
   end-to-end, not code reading — `tsc`/unit tests never exercise a real `Decimal`.
3. **`npm run start:dev` (tsx watch) silently skips all DTO validation; the compiled build (`tsc` + `node
   dist/main.js`) does not.** Sent `{"totalPrice":"not-a-number", ...}` to a running `start:dev` instance —
   `SubmitPharmacyOrderQuoteDto`'s `@IsDecimal` never fired; the request reached the domain layer and got a 422 from
   `assertValidFlatQuoteInput` instead of the intended 400 `VALIDATION_ERROR`. The identical request against the
   compiled build correctly 400s with the precise field message. Root cause: esbuild (which `tsx` wraps) has
   incomplete `emitDecoratorMetadata` support for controller-method parameter types — NestJS's `ValidationPipe`
   reads that metadata via reflection to know which DTO class to validate `@Body()` against, gets `Object` instead,
   and its own `toValidate()` skips non-class metatypes by design. **Confirmed dev-tooling-only — the actual
   production path (`npm run build && npm start`) is unaffected** — but every engineer's `start:dev` session
   currently believes DTO validation works when the class-level rules (a wrong type, a missing required field) are
   silently no-ops; only the domain-layer business rules underneath still catch mistakes, and only some of them
   produce an equivalent error. Flagged here rather than fixed — the fix is a tooling choice (swap `start:dev`'s
   transpiler, or accept the gap and always validate against a build before shipping) outside pharmacy-fulfillment's
   own scope, and outside a single module's authority to decide unilaterally.
4. **Real-auth bridge — `medsuper-pharmacy-dashboard` had never actually been able to authenticate against this
   backend.** Discovered empirically: the dashboard's login (`MockAuthService`) has always been a fully separate,
   self-contained demo layer with no path to a real backend JWT — confirmed live in the browser, where "live mode"
   correctly showed a 401 "session expired" gate (the frontend's own error handling worked correctly; there was
   simply never a real token to send). The user's direction was explicit: stop using mock, wire real credentials,
   real experience — not a product decision this backend module gets to make alone, but a straightforward
   plumbing gap once directed. Backend change needed for it, small and justified: `GetCurrentUserUseCase`
   (`GET /v1/auth/me`) gained `contextId: string | null` — the caller's own active-membership scope id (a pharmacy
   branch id for `PHARMACY_STAFF`), resolved from `roleMembershipId` already in the JWT via the same
   `findActiveByUser` list the use-case already fetched. Not in the JWT itself by design (every use-case in this
   module already re-resolves branch scope server-side via `GetActiveRoleMembershipUseCase`, never trusting a
   claim) — this is purely a display convenience for a staff client's own "which branch am I" question, still just
   an extra field on an existing, already-authenticated read. No new backend behavior invented beyond that: the
   dashboard's `HttpAuthService` (frontend-side) is built entirely from existing, unmodified endpoints —
   `POST /auth/password/login`, `GET/PATCH /auth/me`, `POST /auth/password/set` (bearer-authorized, no
   old-password check — the JWT already proves identity, so "change password" and "set password" are the same
   call), `POST /auth/password/forgot` + `/password/reset/verify-code` + `/password/reset` (real `requestId`+`code`
   OTP-style flow, not the single-token magic-link shape the dashboard's UI was built around — bridged by
   concatenating `requestId:code` into the one opaque `token` string the existing `AuthService` interface already
   carries, plus one new code-input field on the reset page; a genuinely secondary flow, wired correctly but not
   itself part of this pass's browser verification), `POST /auth/logout`, `POST /auth/token/refresh`,
   `GET /pharmacy-branches/{id}` (branch/pharmacy display name). A real password was set on a real seeded
   `PHARMACY_STAFF` account via the real `/auth/password/set` endpoint (not a DB script) for verification.
5. **Verified end-to-end through the actual browser, real credentials, real backend, zero mock**: real
   phone+password login → real dashboard (real staff name, real branch name/address, all from `/auth/me` +
   `/pharmacy-branches/{id}`) → real queue (server-rendered, real bearer token attached server-side) → real quote
   submitted through the actual `QuoteEditor` UI form (persisted `175.50` exactly, confirmed in Postgres) → real
   patient approve/pay (`PAID`) → real fulfill via the actual UI button (`READY_FOR_PICKUP`) → real complete via the
   actual UI button with its confirmation dialog (`FULFILLED`) → confirmed in Postgres. A full page refresh mid-flow
   correctly showed the persisted `ACCEPTED` state (no frontend-only fake persistence). The audit page correctly
   showed its honest "not implemented server-side yet, mock mode only" error rather than fabricating data.
   Reject's business logic was proven correct via direct real HTTP (decline-unresponded-broadcast,
   whole-order-reject-with-reason, and the required-reason 422) rather than the browser specifically — the same
   `runMutation`/action-button code path already proven live for quote/fulfill/complete.

**Verification (this pass)**: backend `build` ✅, `lint` ✅, unit+integration tests 330/332 ✅ (2 unrelated
PostGIS environment failures), `tsc --noEmit` (frontend) ✅, `next build` (frontend) ✅ (including the new
`/api/auth/refresh` route). Real backend HTTP: full workflow, 5 concurrency races, 3 IDOR cases, RBAC 403, 401/404
paths — all real. Real browser: real login through real completion, one full cycle, plus the audit page's honest
mock-only error state. Not run: reject through the browser specifically (covered via direct HTTP instead); a live
SMS/email provider for the password-reset flow (dev-only, `LoggingOtpSender`-equivalent server-log code, same
precedent as OTP login).
request, unchanged for this follow-up pass.

## PART 43 — Pharmacy Audit Trail Read Endpoint (2026-08-29)

Closes `medsuper-pharmacy-dashboard/docs/PROPOSED_CONTRACT.md` §6, the last
open gap Part 40/41/42 all left unaddressed: `GET /v1/pharmacy-audit` did not
exist, so `HttpPharmacyOrdersService.listAuditTrail` threw a documented `501`
and the dashboard's `/audit` page ran mock-only in live mode (confirmed by
Part 42's own browser verification, item 5 above).

1. **No new table, no migration.** Every `pharmacy-fulfillment` use-case
   already calls `AuditService.record` on every state change (`create`,
   `quote`, `reject`, `fulfill`, `complete`, broadcast accept/decline) — the
   write side was complete since Part 39/40. Only a read path was missing.
2. **`AuditService.listByResource(db, resourceType, resourceIds)`** (new,
   `audit.service.ts`/`audit-log.repository.ts`) is the only sanctioned way
   for another module to read `audit_logs` — Part 05's "no cross-module
   infrastructure reach" rule means `pharmacy-fulfillment` was not allowed to
   query `AuditLogRepository` directly, so the read method was added to the
   `audit` module itself and exported, mirroring how `record` was already
   exposed.
3. **New `ListPharmacyAuditUseCase`/`PharmacyAuditController`**
   (`pharmacy-fulfillment/application/`, `.../api/`), registered as a sibling
   controller (`@Controller('pharmacy-audit')`) alongside
   `PharmacyOrdersController`, not nested under it — matching the
   dashboard's own contract path. `PHARMACY_STAFF` only: this console has no
   patient-facing surface (ADR-006), so there is no patient-scoped branch to
   support here, unlike `ListPharmacyOrdersUseCase`.
4. **Raw `audit_logs.action` strings map onto the dashboard's own
   `AuditAction` vocabulary**, not the reverse — `pharmacy-order.create` →
   `ORDER_RECEIVED`, `.quote` → `QUOTE_SENT`, `.reject` → `ORDER_REJECTED`,
   `.complete` → `COMPLETED`; `.fulfill` resolves to `MARKED_READY` or
   `HANDED_TO_COURIER` from the order's `fulfillment_type` (not derivable
   from the action string alone). Broadcast accept/decline and the patient's
   `approve` are not part of that vocabulary and are dropped, not mapped —
   same "unreachable/out of scope for this console" precedent as
   `SUBSTITUTION_PROPOSED` (Part 40 item 1).
5. **`detail` is reconstructed from the order's current row, not a stored
   value**, because none was ever written: `audit_logs` has no free-text
   column beyond `reason_code`, which no pharmacy-fulfillment use-case
   populates. `quote`/`reject`'s own flat-quote and rejection columns
   (`total_price`/`currency`, `rejection_reason`/`rejection_note`, all added
   Part 40) already carry what a `QUOTE_SENT`/`ORDER_REJECTED` entry's detail
   needs, and each transition is terminal (one quote, one rejection, ever,
   per order) — so reading the current row is equivalent to having captured
   the detail at write time. `MARKED_READY`/`HANDED_TO_COURIER`/`COMPLETED`
   have no note column at all (`fulfill`/`complete` are pure status flips)
   and correctly return `null` in live mode, a real (documented, not
   accidental) mock/live divergence from the mock's optional `note` param.
6. **`search`/`action` filtering and pagination happen in application
   memory, not SQL**, over `findAllForBranch`'s full, unpaginated result for
   the caller's branch: both depend on the enriched entry (patient name, an
   order code computed from `orderId` the same way the frontend does,
   per-action `detail`), not on any single indexed column either table
   could filter on directly. Accepted MVP-scale tradeoff, same reasoning
   already given for `ListPharmacyOrdersUseCase`'s per-row enrichment N+1
   (Part 40).
7. **The wire response has no `orderCode` field.** It stays a frontend-only
   presentation value (`shortOrderCode`, dashboard `src/lib/utils/format.ts`)
   — the backend derives the identical string server-side only to match
   `search`, never to put it on the wire, so the two implementations can't
   drift into disagreement about the format.

**Verification (this pass)**: backend `tsc --noEmit` ✅, `eslint` ✅, full
`pharmacy-fulfillment`+`audit` Jest suite 112/112 ✅ (16 suites, including a
new `list-pharmacy-audit.use-case.spec.ts` covering the 403-no-membership
case, action mapping/fulfillment-type resolution, action+search filtering,
and offset-cursor pagination). Not run: a live-Postgres/browser check of this
specific endpoint (Part 42's real-infrastructure pass above verified
everything else in this module against a real database; this endpoint was
added after that pass and inherits the same real schema/columns it already
proved out, but wasn't itself re-verified live in this session) — flagged
here rather than silently assumed, per this file's own "don't claim success
without evidence" rule (`MEMORY.md` §14.5).

## PART 44 — Patient-Chosen Branch on Order Creation + Prescription Notes Persistence (2026-08-31)

`med-super`'s pharmacy-booking flow lets the patient pick one specific
branch before reviewing/confirming an order — `POST /v1/pharmacy-orders`
had no way to express that (`lat`/`lng`-only, broadcasts to every nearby
verified branch). Separately, `POST /v1/prescriptions/upload`'s `notes`
field was accepted by that endpoint's DTO but never persisted anywhere.

1. **`CreatePharmacyOrderDto.pharmacyBranchId` (optional, UUID).** When
   given, `CreatePharmacyOrderUseCase` validates it via
   `GetPharmacyBranchUseCase` (exists, `VERIFIED`, delivery-capable if
   `fulfillmentType === 'DELIVERY'`) and broadcasts to that branch alone —
   `PharmacyOrderBroadcastRepository.createMany` already takes a list of
   branch ids, so a single-element list needed no repository change.
   `accept`/`decline`/`quote` are untouched: the chosen branch still has to
   `accept` the order like any other broadcast candidate, first-accept-wins
   included, since exactly one candidate is still a broadcast, not a direct
   assignment. When omitted, behavior is unchanged — nearest-verified-branch
   search as before. `GetPharmacyBranchUseCase` is now exported from
   `ProviderDirectoryModule` (previously provider-only) so
   `PharmacyFulfillmentModule` can inject it.
2. **`GetAcceptedPrescriptionForOrderUseCase` now also accepts
   `QUALITY_CHECK_PASSED`, not just `ACCEPTED`.** `ACCEPTED` only happens via
   `POST /v1/prescriptions/:id/review` — a `PHARMACY_STAFF`-only endpoint
   that turned out to be dead code in practice: checked
   `medsuper-pharmacy-dashboard`'s API client directly, and it never calls
   it anywhere. Nothing in the current ecosystem (`med-super` or the
   dashboard) can ever produce an `ACCEPTED` prescription, so requiring it
   before order creation made every order permanently uncreateable, not a
   guarded workflow. The dashboard's actual approval step is the *order's*
   flat-total `quote` (Part 40) — reviewed off the prescription image
   directly, no separate content-review step — which still runs entirely
   unchanged after this: an order still starts `RECEIVED` and needs a
   branch to `accept`+`quote` it, same as before.
3. **`assertHasFulfillableItems`'s filter no longer requires `drug_code`.**
   Same root cause: `drug_code` can only be set via
   `setDrugCodeAndQuantity`/`createReviewed`, both gated by the same
   review-that-never-happens (and further enforced by a DB trigger on
   `drug_code` writes) — requiring it made every prescription's items
   permanently unfulfillable. `medsuper-pharmacy-dashboard` never reads
   `drug_code` either (Part 40: flat total off the image, no per-item drug
   data). An item now only needs a `quantity` plus either a real `drug_code`
   or OCR's free-text name (`drug_name_free_text`) to be fulfillable.
   `FulfillableItem.drugCode` is now `string | null` accordingly.
4. **`Prescription.notes` (new column, nullable text).** `PrescriptionRepository.create`
   and `UploadPrescriptionUseCase` now pass it through;
   `GetPrescriptionSummaryUseCase`/`GetPrescriptionUseCase` and
   `PharmacyOrderDetail.patientNote` (via `buildPharmacyOrderDetail`) now
   surface the real value instead of a hardcoded `null`.

**Verification (this pass)**: backend `tsc --noEmit` ✅. Touched unit specs
(`upload-prescription`, `get-prescription`, `get-prescription-summary`,
`get-accepted-prescription-for-order`, `create-pharmacy-order`,
`get-pharmacy-order`, `list-pharmacy-orders`) 37/37 ✅. Full suite: 313 unit
tests pass (62 suites); the 6 `*.integration.spec.ts` suites fail in this
environment with `Can't reach database server at localhost:5432` (no local
Postgres/docker running here) — a pre-existing environment limitation, not
caused by this change; not re-verified against a real database.

## PART 45 — Self-Service Profile Reads/Edits for Patient and Doctor (2026-08-31)

`med-super` audited its own patient- and doctor-profile screens against the
real backend and found: (1) a patient's own `email` was write-only (`PATCH
/v1/auth/me` accepted it, `GET /v1/auth/me` never returned it), and (2)
`med-super`'s doctor-profile screen called an entirely invented
`/v1/provider/me` that has never existed anywhere in this backend — no
controller, DTO, or use-case, confirmed by grep across the whole repo.

1. **`GetCurrentUserResult` now includes `email`.** `GetCurrentUserUseCase`
   reads `user.email` (a column that already existed, just never
   surfaced) — no schema change. `PATCH /v1/auth/me`'s response already
   re-reads through this same use-case, so it picks the field up for free.
2. **`GET /v1/doctors/me` / `PATCH /v1/doctors/me` (new, `DOCTOR`-only)**
   replace the invented `/v1/provider/me`. `GetMyDoctorProfileUseCase`
   resolves the caller's own `Doctor` row via `Doctor.user_id` (new
   `DoctorRepository.findByUserId`/`findByUserIdWithUser`) rather than a
   path param — same "server resolves the caller's own scope" convention
   `PHARMACY_STAFF`'s branch-scoped endpoints already use. Its response
   includes `licenseNumber`, which the public `GET /v1/doctors/{id}`
   deliberately omits (a license number is the doctor's own business to see,
   not public listing data).
3. **The self-edit is narrower than the Admin `PATCH /v1/doctors/{id}`, on
   purpose.** `UpdateMyDoctorProfileDto`/`UpdateMyDoctorProfileUseCase` only
   touch `bio`/`degree`/`experienceYears` (`DoctorRepository.update` extended
   to accept them). `specialtyCode`/`licenseNumber`/`regionCode` stay
   Admin-only — a doctor can't re-specialize or re-license themselves.
   `photoUrl` is excluded entirely (not even accepted-and-dropped): no
   object-storage decision exists yet for doctor photos, same gap as
   `ProviderVerificationDocument.file_url` and prescription uploads.
4. **Route order**: `@Get('me')`/`@Patch('me')` are registered on
   `DoctorsController` before the existing `@Get(':doctorId')`/`@Patch(':doctorId')`
   — a literal `me` segment would otherwise be captured by the dynamic
   `:doctorId` param and rejected by its `ParseUUIDPipe` before ever reaching
   a `me`-specific handler.

**Verification (this pass)**: backend `tsc --noEmit` ✅. New specs
(`get-my-doctor-profile`, `update-my-doctor-profile`) plus the updated
`get-current-user` spec: 9/9 ✅. Full suite: 318 unit tests pass (64
suites); the 6 `*.integration.spec.ts` suites still fail in this environment
for the same pre-existing `localhost:5432` reason noted above.

## PART 46 — Pharmacy Order lat/lng Made Conditional + OCR Stub Change (OPEN DECISION) (2026-09-01)

Found while manually exercising the full pharmacy-order flow end-to-end
against a real local Postgres (first time this flow was run against a real
database rather than mocks/unit tests in this repo's history):

1. **`POST /v1/pharmacy-orders`'s `lat`/`lng` are now required only when
   `pharmacyBranchId` is omitted**, not unconditionally as File 12 Part
   39.2 originally stated. `CreatePharmacyOrderDto.lat`/`lng` are now
   `@IsOptional()`; `CreatePharmacyOrderUseCase.execute` throws a new
   `PHARMACY_ORDER_LOCATION_REQUIRED` (422) only on the no-branch-chosen
   path, where `findNearestBranches` genuinely needs a location to search
   from. A chosen branch is broadcast to directly and never reads `lat`/
   `lng` at all (`resolveChosenBranch` never touches them) — requiring a
   GPS read to submit an order the caller already fully specified was an
   unnecessary UX blocker (confirmed live: a denied/unavailable browser
   geolocation permission silently prevented every order submission,
   including PICKUP orders with an explicit branch, before this change).
   `med-super`'s `PharmacyOrderController.submit`/
   `PharmacyOrderRemoteDatasource.create` updated to match (`lat`/`lng`
   now nullable, only sent when known).

2. **`NoOpOcrExtractor` now fabricates one placeholder free-text item per
   uploaded file instead of returning zero — this is an OPEN DECISION, not
   a ratified File 10/12 rule.** Root cause: with `DEC-005` (OCR vendor)
   unresolved, every patient-uploaded prescription in this codebase
   previously ended up with **zero** `prescription_items` rows (OCR was the
   only item-creation path reachable from `UploadPrescriptionUseCase`; the
   other one, `ReviewPrescriptionUseCase`, is `PHARMACY_STAFF`-only and
   `med-super`'s patient app never drives it). That made
   `assertHasFulfillableItems` reject 100% of orders with
   `NO_FULFILLABLE_ITEMS` (422), permanently, for any prescription uploaded
   through the real patient app — not a bug introduced by this pass, a
   pre-existing gap this pass is the first to have actually hit by running
   the flow for real. The fabricated item
   (`drugNameFreeText: '[DEV PLACEHOLDER] Unidentified medication — no OCR
   vendor configured'`, `quantity: 1`, no `drug_code`) exists solely so the
   pharmacy-order flow is exercisable end-to-end in dev/QA.
   **This must be revisited — not silently kept — once `DEC-005` is
   resolved or a real manual-item-entry path reaches the patient app**; see
   the comment on `NoOpOcrExtractor.extract` for the exact revert
   condition. Flagging it here rather than treating it as settled, per the
   explicit instruction that led to this change.

**Verification (this pass)**: backend `tsc --noEmit` ✅, new/updated specs
in `create-pharmacy-order.use-case.spec.ts` (2 new: chosen-branch-without-
location succeeds, no-branch-and-no-location 422s) — 12/12 ✅; full
`src/modules/prescriptions/` suite 35/35 ✅ (unaffected in assertions,
`NoOpOcrExtractor` isn't spec'd directly). `med-super`: `flutter analyze`
clean, `pharmacy_booking`/`auth` suites pass (76 + 58) after updating
`pharmacy_order_controller_test.dart` and `pharmacy_select_screen_test.dart`
for the new conditional-location and no-pre-selection/delivery-capability
behavior described in this same session.

## PART 47 — Laboratory Module Un-Postpone + `medsuper-laboratory-dashboard` Connection (2026-09-02)

The user explicitly asked to un-postpone `laboratory` (module map, root
`README.md`/`MEMORY.md`), build a real backend from scratch, and connect
`medsuper-laboratory-dashboard` to it "without gaps." Unlike Pharmacy
Fulfillment (Part 39/40, which reconciled two *conflicting* pre-existing
specs), Laboratory had zero Prisma models, zero endpoints, and no File 10/11
engineering spec — but the dashboard's own `src/lib/api/types.ts`/
`service.ts`/`mock-service.ts` was already a complete, internally-consistent
design. This pass builds directly against that contract as the sole
authority, the same relationship Part 40 established for pharmacy once its
own reconciliation was done — no invented shape here needed reconciling.

1. **New `prisma/schema/laboratory.prisma`**: `Laboratory`/`LabBranch`
   (mirrors `Pharmacy`/`PharmacyBranch` exactly; `LabBranch` adds
   `home_collection_capable Boolean` per the dashboard's
   `LabBranch.homeCollectionCapable`), `TestCatalog` (code PK, mirrors
   `DrugCatalog` minimally), `LabOrder` (flat quote fields, `queue_number`,
   `booking_code`, `recollection_required`; `rejection_reason` is a plain
   `String`, **not** a Postgres enum — the dashboard's own
   `RejectOrderRequest.reason` is free-text, unlike pharmacy's closed
   `PharmacyOrderRejectionReason` set), `LabOrderItem`, `LabResultDocument`
   (one-directional FK via `item_id @unique`, not a bidirectional 1:1 —
   the initial two-sided-FK draft was rejected by Prisma validation),
   `LabOrderNote` (append-only, no `version`/`updated_at`). Four new enums
   in `shared.prisma` (`LabOrderStatus`/`CollectionType`/`ItemResultState`/
   `ResultReviewState`), copied 1:1 from the dashboard's own `types.ts` —
   the only authoritative source. Migration
   (`20260902000000_add_laboratory_module`) hand-written per this
   environment's documented `prisma migrate dev` non-interactive-refusal
   workaround (`MEMORY.md` §8); `db:migrate:deploy` against a real Postgres
   was **not** run this pass (no local DB provisioned here, same
   before-verification gap prior passes have flagged rather than silently
   assumed away).
2. **Custody trail reuses `audit_logs`, no new table** — every use-case
   calls `AuditService.record`, exactly Part 43's precedent. One real
   difference from pharmacy: lab custody events **recur** (multiple notes,
   multiple per-item results, possible reject→recollect cycles), so
   `detail` can't be reconstructed from the order's current row the way
   pharmacy's one-shot quote/reject could (Part 43 item 5). This is the
   first module to actually populate `audit_logs.reason_code` (declared
   since before this pass, never used) with the event's own detail text at
   write time instead — `ListLabAuditUseCase` then just reads it straight
   off, no reconstruction logic needed. `encodeCustodyAction`/
   `decodeCustodyAction` (`domain/custody-action.util.ts`) map the
   dashboard's own 15-value `CustodyEventType` vocabulary onto
   `laboratory.lab-order.<kebab-event>` 1:1 — no fulfillment-type-style
   disambiguation needed here, unlike pharmacy's `fulfill` action (Part 43
   item 4).
3. **Closes a real, confirmed gap in the dashboard's own mock**: nothing in
   `MockLaboratoryOrdersService` ever moved `QUOTED → AWAITING_SAMPLE`, even
   though `BOOKING_CONFIRMED` was already a declared `CustodyEventType` and
   `bookingCode` an already-declared `LabOrder` field — every quoted order
   was permanently stuck. New `POST /lab-orders/{id}/confirm-booking`
   (`ConfirmLabBookingUseCase`, `LAB_STAFF`) implements the dormant
   transition and issues an `LB-XXXXXX` code (`randomInt`-based alphabet,
   excludes `0/O/1/I` to avoid phone/reception mis-reads — same reasoning
   `generateBookingCode`'s doc comment states). Frontend parity: added
   `confirmBooking` to `LaboratoryOrdersService`/
   `MockLaboratoryOrdersService` too (mock issues a `BC-####` code instead —
   cosmetic difference only, nothing parses the format), plus a new staff
   "تأكيد الحجز وإصدار الكود" button in `order-detail-pane.tsx`'s `QUOTED`
   footer, so mock mode stops being permanently stuck at `QUOTED` as well.
   Confirmed with the user before building (payment timing stays
   out of scope — `DEC-002` — matching exactly what the dashboard already
   models: no `PAID`-style gate blocks any transition today, and
   `PayableType.LAB_ORDER` stays reserved-but-unused).
4. **Minimal real `PATIENT`-role `POST /lab-orders`** (`CreateLabOrderUseCase`)
   was added so the whole loop has one genuine entry point, confirmed with
   the user — simpler than `CreatePharmacyOrderUseCase`: a lab order is
   assigned to exactly one chosen branch at creation, never broadcast/
   contested between branches. **Not wired into any Flutter screen** — the
   dashboard's own code comment states plainly "no 'new order' flow exists
   in this console," and this endpoint exists to make the module curl/
   Postman-testable end-to-end, not because a mobile screen calls it yet.
5. **`buildLabOrderDetail`'s `quote.quotedBy` has no backing column.**
   Unlike pharmacy's quote (which never needed a "quoted by" field), the
   dashboard's `LabQuote.quotedBy: string` is read directly by
   `order-detail-pane.tsx` (`tf(t.drawer.quotedBy, {name: ...})`), but no
   `quoted_by_user_id` column was added to `LabOrder` — adding one would
   duplicate what the custody trail already records. Fixed by deriving it
   in the mapper itself: the `QUOTE_SENT` custody event (already fetched
   and passed into `buildLabOrderDetail` by both `GetLabOrderUseCase` and
   `ListLabOrdersUseCase`) carries the acting staff member's `actorName`,
   reused as `quotedBy` rather than adding a redundant denormalized column.
6. **Frontend wiring is fully live, not partial**: new
   `src/lib/api/http-service.ts` (`HttpLaboratoryOrdersService`) implements
   every `LaboratoryOrdersService` method against the routes above, mirrors
   the pharmacy adapter's envelope/timeout plumbing exactly (same
   `Decimal`-as-string conversion for `quote.totalPrice`/item `unitPrice`,
   same no-`orderCode`-on-the-wire convention for the audit list). HTTP
   status → `LabApiError` mapping was derived from this repo's *actual*
   error taxonomy (`domain-errors.ts`), not guessed: 404→`not_found`,
   409→`conflict`, 400 (always `VALIDATION_ERROR`, class-validator
   failures)→`validation_error`, 422 (always `BusinessRuleError`, an
   open-ended code set)→`invalid_transition`; 401/403/500/network are left
   as plain `Error`s — `use-lab-orders.ts`'s `act()` catch already degrades
   any non-`LabApiError` to a generic, honest `{ok:false,
   reason:"generic"}` outcome, so no new `LabApiError` kind was needed for
   them. `src/lib/api/index.ts`'s selector and `src/lib/config.ts`'s
   `isMockMode()` both flip on `NEXT_PUBLIC_API_BASE_URL` now, same as the
   pharmacy dashboard's own selector — previously both were hardcoded to
   stay mock-only regardless of env, a structural gate this pass removes
   now that real routes exist.
7. **Known gap, stated up front rather than discovered later: no auth
   bridge exists for this console yet.** `queue-toolbar.tsx`'s own comment
   already called this console's session "fixed... until branch-scoped
   authorization lands" — there is no login flow, no token of any kind,
   anywhere in `medsuper-laboratory-dashboard`. `HttpLaboratoryOrdersService`
   therefore sends no `Authorization` header at all; every real call will
   401 against `JwtAuthGuard` until a real-auth pass (mirroring the
   pharmacy dashboard's own separate, later Part 42 pass) is done. This is
   an explicitly flagged follow-up, not a silent scope expansion into
   porting pharmacy's ~15-file auth subsystem in this same pass.

**Verification (this pass)**: backend `tsc --noEmit` ✅, `eslint
src/modules/laboratory` ✅, `jest src/modules/laboratory` 19/19 suites,
84/84 tests ✅ (one spec per use-case, this codebase's universal
convention). Frontend (`medsuper-laboratory-dashboard`): `tsc --noEmit` ✅,
`eslint src/lib/api src/lib/mock src/lib/config.ts src/features/laboratory`
✅. **Not run this pass**: `db:migrate:deploy` against a real Postgres, a
live browser click-through of the new confirm-booking button, and any
verification of the live HTTP adapter against a running backend — no local
DB is provisioned in this environment, and the auth-bridge gap (item 7)
means a live-mode click-through would 401 immediately regardless. All
three are natural next passes, the same shape as pharmacy's own later
real-Postgres/real-auth passes (Part 42) already took.

## PART 48 — Laboratory Real-Auth Bridge (2026-09-02)

Closes item 7 of Part 47, the same day, at the user's explicit direction
("start the auth bridge now" after being asked whether to defer it).
Mirrors `medsuper-pharmacy-dashboard`'s own Part 42 real-auth pass
file-for-file wherever the two dashboards' existing auth scaffolding was
already identical — which turned out to be almost everywhere, a correction
worth stating plainly: an earlier claim in this same session ("no login
flow of any kind exists anywhere in this codebase") was **wrong**.
`medsuper-laboratory-dashboard` already had the *entire* mock auth
scaffold pharmacy had before its own Part 42 — `lib/auth/mock-auth-service.ts`,
`mock-store.ts`, `rate-limit.ts`, `session.ts`, `token.ts`, a full
`app/(auth)/login`+`forgot-password`+`reset-password` UI, and every
`app/api/auth/*` route handler — just never connected to a real backend.
The actual task was a swap, not a from-scratch build.

1. **Backend needed almost nothing** — `POST /auth/password/login`,
   `GET/PATCH /auth/me`, `POST /auth/password/set`, `POST /auth/password/forgot`,
   `POST /auth/password/reset(/verify-code)`, `POST /auth/logout`,
   `POST /auth/token/refresh` were all already role-agnostic (built once
   for `PATIENT` in Phase 1, reused verbatim by `PHARMACY_STAFF` in Part 42,
   now by `LAB_STAFF` with zero backend changes to any of them).
   `GetActiveRoleMembershipUseCase`/`GetCurrentUserUseCase` already resolve
   any `RoleContextType` generically. The **one** real gap: no endpoint
   existed to fetch a lab branch's display info for the post-login header,
   mirroring `GET /pharmacy-branches/{id}`'s role in the sibling console.
2. **New, deliberately minimal `GET /lab-branches/{branchId}`**
   (`LabBranchesController`/`GetLabBranchUseCase`, `LAB_STAFF` only,
   registered in `laboratory.module.ts`). Unlike
   `GetPharmacyBranchUseCase` (a public, patient-facing directory lookup
   that needs `provider-visibility.rules.ts`'s status/verification
   computation), this is never anonymous and never about anyone else's
   branch — the check is a plain `membership.contextId === branchId`
   match, `RESOURCE_NOT_OWNED` (403) otherwise. Full branch directory CRUD
   (search, verify, suspend, self-service edit), mirroring
   `provider-directory`'s pharmacy equivalent, stays explicitly out of
   scope — this endpoint exists solely to back the auth bridge's branch
   display, the same reason the pharmacy equivalent was ever built.
   `LabBranchRepository.findById` gained a sibling
   `findByIdWithRelations` (includes `laboratory`+`address`) rather than
   changing the existing method's shape, since `CreateLabOrderUseCase`
   still only needs the bare row.
3. **`src/db/seed.ts` gained a real, loggable-in `LAB_STAFF` test account** —
   a genuine improvement over the pharmacy staff seed it sits next to:
   the existing `pharmacyStaffUser` block sets neither `password_hash` nor
   `context_id`, so that seeded account cannot actually complete
   `POST /auth/password/login` or pass any branch-scoped check as
   committed (whatever real credentials pharmacy's own Part 42 verification
   used must have been set up out-of-band, not through this script). The
   new lab block seeds a demo `Laboratory`/`LabBranch`/`Address` (fixed
   UUIDs, same pattern as `demoPharmacies`) and a `+201000000004` user with
   both `password_hash` (`argon2.hash`, the same call
   `LoginWithPasswordUseCase`/`SetPasswordUseCase` verify against) and
   `context_id` pointing at the seeded branch — so a real Postgres run of
   this script alone makes the whole flow curl/browser-testable with no
   manual DB edit first. Flagging, not silently fixing, the pre-existing
   pharmacy gap this comparison surfaced — out of scope to touch here.
4. **Frontend swap mirrors pharmacy's exactly, plus one structural fix.**
   New `src/lib/auth/http-auth-service.ts` (`HttpAuthService`, real
   `AuthService` implementation) and `backend-tokens.ts` (`ms_at`/`ms_rt`
   cookie pair, access token non-httpOnly for client-side bearer
   attachment, refresh token httpOnly). One difference from pharmacy
   worth naming: pharmacy already had a dedicated `lib/auth/service.ts`
   factory seam every route handler imported from, so its swap touched
   exactly that one file. The lab dashboard had no such seam — all 8
   `app/api/auth/*` route handlers imported `getAuthService` directly from
   `mock-auth-service.ts`. Rather than leave that inconsistency (and the
   sibling-repo doc's own stated goal, "deliberately near-identical in
   plumbing so a fix in one ports to the other verbatim"), this pass adds
   the missing `lib/auth/service.ts` seam and repoints all 8 imports at
   it — `mock-auth-service.ts` itself is untouched and stays in the repo,
   unused, same "don't delete it" choice pharmacy made.
5. **`logout`/`refresh` are the only two routes that needed real logic**,
   exactly matching pharmacy's own finding — every other route
   (`login`/`profile`/`branch`/`forgot-password`/`reset-password`/
   `reset-password/validate`/`revoke-all`/`change-password`) already goes
   through the `AuthService` seam and needed no changes beyond the import
   path fix in item 4. `logout` now also revokes the real backend refresh
   token and clears both backend-token cookies (previously: local session
   cookie only). `refresh` (new file, mirrors pharmacy's own) mints a
   fresh access token from the httpOnly refresh cookie.
6. **`HttpLaboratoryOrdersService` (Part 47) now attaches a real bearer
   token** — `readAccessToken()` (new, mirrors pharmacy's own) reads
   `ms_at` from `document.cookie` client-side or via `next/headers`
   server-side, and a 401 triggers exactly one `/api/auth/refresh` retry
   before surfacing normally. This was the one piece of Part 47 explicitly
   left as a stated, deliberate gap ("no Authorization header — this
   console has no auth bridge yet") — closed here, not forgotten.
7. **Two stale UI surfaces corrected, not just left as future cleanup**
   since this pass touches exactly what they were describing:
   `queue-toolbar.tsx`'s "BRANCH-SCOPED · MOCK" badge is now conditional
   on `isMockMode()` (was a hardcoded `· MOCK` suffix regardless of mode —
   would have been actively misleading once live mode became real), and
   the login form's mock-credentials hint (`tamer@medsuper.local`/
   `Lab@2026` — email-based, which the real backend's
   `normalizeToE164`-gated login never accepts anyway) is now gated behind
   `isMockMode()` too, mirroring pharmacy's own identical fix at its own
   Part 42.

**Verification (this pass)**: backend `tsc --noEmit` ✅, `eslint
src/modules/laboratory src/db/seed.ts` ✅, `jest src/modules/laboratory`
20/20 suites, 88/88 tests ✅ (new `get-lab-branch.use-case.spec.ts`).
Frontend (`medsuper-laboratory-dashboard`): `tsc --noEmit` ✅, `eslint
src/lib/auth src/lib/api src/app/api/auth src/features/laboratory` ✅.
**Not run this pass, same stated gap as Part 47**: `db:migrate:deploy`
against a real Postgres and any live browser click-through — no local DB
is provisioned in this environment. The seeded `LAB_STAFF` account (item 3)
means that verification pass, whenever it happens, needs no manual setup
first — a meaningful difference from Part 47's own hand-off state.

---

## PART 49 — Doctor Dashboard Backend Integration (2026-09-04)

Closes the last major MVP surface that had no backend at all: `med-super`'s
`lib/features/provider_dashboard/`, which until now called seven invented
`/v1/provider/*` routes (`appointments`, `patients`, `notifications`,
`clinic-settings`, `schedule`, `change-password`, `avatar`) that exist nowhere
in this repo. Profile was the sole exception, wired to the real
`GET`/`PATCH /v1/doctors/me` by Part 45.

This Part builds the **doctor-scoped authorization primitive** that Part 33.1
and Part 35.8/35.14 each deferred for want of one, then uses it to un-defer
schedule-template self-service and doctor appointment access. Both deferrals
said explicitly that the primitive "belongs to whoever does the Provider
Dashboard backend work" — this is that work.

**Nothing on the existing patient or Admin surface changes.**
`/v1/appointments/*` stays `@Roles(PATIENT)` and byte-identical;
`/v1/schedule-templates` stays `@Roles(ADMIN)`.

### 49.1 The ownership primitive: `ResolveDoctorScopeUseCase`

New, in `provider-directory` (the module that owns `doctors` and
`doctor_clinic_affiliations`), and **exported** so `scheduling-appointments`
can consume it without reaching into that module's `infrastructure/` (Part
05). It resolves the caller's `Doctor` row from the JWT's `sub` and returns
`{ doctorId, affiliations[], affiliationIds[], clinicBranchIds[] }`.

Three decisions inside it:

1. **Ownership is derived from `Doctor.user_id`, never from a token claim or
   a client-supplied id.** `RoleMembership.context_id` is `null` for `DOCTOR`
   memberships (see the `@@unique` comment on that model), so the `doctors`
   row is the only authority on which affiliations a caller owns.
2. **A `PAUSED` affiliation stays in scope.** Pausing is how a doctor steps
   back from a branch; it is not a loss of ownership, and a paused
   affiliation must remain readable and resumable.
3. **A soft-deleted doctor resolves to 404**, checked here rather than by
   changing `DoctorRepository.findByUserId` (which other callers share).

Everything doctor-scoped in this Part decides authorization by membership of
`affiliationIds`/`clinicBranchIds`, inside the application layer — never in a
controller, and never by trusting a path param. A non-member id is reported
as **404, never 403** (existence hiding, the convention Part 35.11 already
set), so an id cannot be probed for membership of another clinic.

`PATCH /v1/doctors/me` also gains the `audit_logs` row it was missing — the
one self-service edit in `provider-directory` that wasn't audited.

### 49.2 Route shape: `/v1/doctors/me/...`, not `/v1/provider/...`

Every doctor-scoped route is mounted under `doctors/me`, matching the
convention already used by `GET /v1/doctors/me` (Part 45) and the
"server resolves the caller's own scope" reads elsewhere. The frontend's
invented `/v1/provider/*` prefix is **not** adopted, with one exception left
alone: `/v1/provider/assistants` already shipped under it.

Added routes:

| Route | Purpose |
|---|---|
| `GET /v1/doctors/me/clinics` | the caller's clinics/branches |
| `PATCH /v1/doctors/me/clinics/branches/{branchId}` | operational branch data |
| `PATCH /v1/doctors/me/clinics/affiliations/{affiliationId}` | pause/resume |
| `GET /v1/doctors/me/schedule-templates` | weekly availability |
| `POST /v1/doctors/me/schedule-templates` | create a window |
| `PATCH /v1/doctors/me/schedule-templates/{id}` | update a window |
| `DELETE /v1/doctors/me/schedule-templates/{id}` | stop future generation |
| `GET /v1/doctors/me/appointments` | the appointment queue |
| `GET /v1/doctors/me/appointments/{id}` | detail incl. patient contact |
| `POST /v1/doctors/me/appointments/{id}/cancel` | provider cancellation |
| `POST /v1/doctors/me/appointments/{id}/reschedule` | provider reschedule |

`/v1/provider/{patients,notifications,change-password,avatar}` are **not**
built: patients/notifications belong to modules that do not exist yet
(Notifications is Phase 8), password change already exists as
`POST /v1/auth/password/set`, and avatar upload is blocked on `DEC-009`.
They stay mock-only in the client and are labelled as such.

### 49.3 Sensitive/legal clinic data vs. operational branch data

`GET /v1/doctors/me/clinics` deliberately omits `Clinic.legal_name`,
`Clinic.tax_id` and `Clinic.verified_at`: a doctor affiliated with a clinic
is not its legal operator. `clinicStatus`/`branchStatus` **are** returned,
read-only — an unverified or suspended branch is the most common reason a
doctor's slots stop being generated, and the dashboard has to be able to
explain an empty calendar.

The doctor may edit only `phone`, `ianaTimezone`, `address.line1` and
`address.city`. `regionCode`/`countryCode` partition search results and stay
on the Admin route; verification is Admin-only (File 11 07.3).

A clinic branch is a **shared** resource — several doctors can be affiliated
with the same one, so this edit is visible to all of them. That is why every
call writes an `audit_logs` row naming the acting doctor
(`provider_directory.clinic_branch.update_by_doctor`).

### 49.4 Deactivation without deletion

There is no `DELETE` anywhere on the doctor surface. The single deactivation
primitive is `PATCH .../clinics/affiliations/{id}` with
`status: ACTIVE|PAUSED`, which:

- stops future slot generation for that affiliation
  (`ListSchedulableAffiliationsUseCase` filters on `AffiliationStatus`);
- leaves every existing `appointment_slots`/`appointments` row untouched, so
  stepping back from a branch can never silently drop appointments patients
  already hold. Cancelling those stays an explicit per-appointment action.

`consultFee`/`currency` stay Admin-only: the fee feeds the payments
commission split, so it is commercial rather than operational data.

### 49.5 Schedule templates: a thin ownership shell, not a second CRUD

Part 33.1 made schedule-template CRUD Admin-only *because* "provider
self-service requires the Provider Web Dashboard + a `role_membership` for
`DOCTOR`" — both now exist. `ManageMyScheduleTemplatesUseCase` therefore adds
**only** the ownership question and delegates everything else to the existing
`Create/Update/DeleteScheduleTemplateUseCase`: window validation, the audit
write, the optimistic lock and Part 33.8's "future generation only" semantics
are not reimplemented.

Ownership is pushed *into* those use-cases as an `assertOwned` predicate, so
the check runs inside the same transaction as the write rather than in a read
that could go stale before the write lands.

Two contract differences from the Admin routes, both deliberate:

- The doctor routes return **camelCase** (Part 09). The Admin routes still
  return the raw snake_case Prisma model; changing them would break an
  existing public contract for no benefit here.
- The response carries `version`, `clinicBranchId`, `clinicName` and
  `ianaTimezone`, so the dashboard can round-trip the lock token and render
  `"HH:mm"` against the right zone without a second lookup.

### 49.6 Client-supplied optimistic locking

`UpdateScheduleTemplateUseCase`/`DeleteScheduleTemplateUseCase` gain an
optional `expectedVersion`. The Admin routes omit it and keep their original
read-then-write behaviour; the doctor routes round-trip the `version` they
read, so a stale edit loses with `409 OPTIMISTIC_LOCK_CONFLICT` instead of
silently clobbering a concurrent change. Checked inside the write
transaction, so it is a real lock and not a pre-flight guess.

Implementation note: the delete's `version` is carried by a query **DTO**,
not `@Query('version', new ParseIntPipe({ optional: true }))` — under this
app's global `ValidationPipe`, an absent scalar param still reaches
`ParseIntPipe` as a non-nil value, so the `optional: true` form 400s every
caller that omits it. A DTO with an optional field is the pattern every other
query surface here already uses, and behaves correctly.

### 49.7 Appointments: one set of use-cases, two ownership paths

File 11 05.5 always specified appointment access as "the owning patient, or
clinic staff of the associated branch, or the doctor". Part 35.8/35.14 built
the patient half and deferred the rest. This builds the **doctor** half.

`ResolveAppointmentScopeUseCase` returns either
`{kind: PATIENT, patientUserId}` or `{kind: DOCTOR, doctorId, affiliationIds}`
from the actor's `contextType`, and `isAppointmentInScope` decides membership.
`CancelAppointmentUseCase` and `RescheduleAppointmentUseCase` now take their
ownership from that instead of a hard-coded `patient_id === actor.sub`, which
is what lets both routes share one implementation. The scope is resolved
*before* the transaction opens — it reads tables the transaction never writes.

**CLINIC_STAFF stays deferred.** A `CLINIC_STAFF` membership's `context_id`
is the provisioning *doctor*, not a branch, so branch-scoped staff access
still needs a product decision about what a clinic assistant may see. That is
not this change's to make.

Three supporting pieces:

- A separate `WITH_DOCTOR_VIEW` Prisma include, not a widened
  `WITH_SLOT_TIMES`: the patient list must not start paying for a `users`
  join it never renders, and the patient's phone number must not become
  reachable from a shape a patient can request.
- `clinicBranchId` is a *narrowing* filter — it is intersected with the
  JWT-derived affiliation set, never substituted for it, so another clinic's
  branch id yields 404 rather than that clinic's appointments.
- **Bug fixed in passing**: `listForPatient`'s date filter spread `from` and
  `to` as two conditional `start_at` keys, so the second silently overwrote
  the first and a `from`+`to` range degraded into `to`-only. Both bounds now
  build one `start_at` object (`slotStartAtFilter`). This affected the
  existing patient list too; the doctor day view, which always sends both
  bounds, is what surfaced it.

### 49.8 Provider cancellation must say `PROVIDER_REQUEST`

`reason` drives the refund policy — Part 36.8 waives the fee entirely for
`PROVIDER_REQUEST` (File 11 line 475). A doctor sending `PATIENT_REQUEST`
would charge the patient a cancellation fee for the clinic's own decision, so
a `DOCTOR`-scope caller sending anything else is rejected with
`422 CANCELLATION_REASON_NOT_PERMITTED` (and `400` at the DTO boundary on the
doctor route, whose enum has one value). Rejected explicitly rather than
silently rewritten, so a mis-sending client gets fixed rather than masked.

`AppointmentCancelled` now carries `patientId` as the appointment's **own**
patient rather than the actor, plus `cancelledBy: 'DOCTOR'|'PATIENT'` — a
provider-initiated cancellation still concerns the patient, and any future
consumer (Notifications, Phase 8) needs to reach them, not the canceller.

### 49.9 Provider reschedule completes in one transaction

The patient path is unchanged: release the old slot, claim the new one,
create an `AppointmentHold`, mark the old appointment `RESCHEDULED`, return
the unconfirmed hold for the patient to confirm.

The provider path runs that **same spine** and then converts the hold in the
same transaction, producing the new `CONFIRMED` appointment immediately. Every
guard still runs in order (`markHeld` → `markConverted` → `markBooked`); the
hold row is really written and really converted. What it skips is the client
round-trip, and deliberately:

> The hold TTL exists to reserve a slot while a **patient** decides and pays
> (`HOLD_TTL_MINUTES`, 5 minutes). Handing a doctor-initiated move back as a
> patient-owned 5-minute hold would strand the patient with **no**
> appointment whenever they were not holding their phone at that moment — the
> old row is already `RESCHEDULED`, and the reaper would release the new slot.
> There is nothing for the patient to decide or pay here: the consult fee was
> captured at the original confirm.

Consequences, all deliberate:

- The hold is always owned by `appointment.patient_id`, never the actor.
  Identical to the old behaviour on the patient path (ownership guarantees
  they are the same user there), and correct on the provider path.
- `payment_intent_id` is **carried over** to the new appointment rather than
  re-captured, so a later cancellation refunds the right intent.
  `PaymentIntent.payable_id` still names the original appointment — the money
  trail is the chain of `rescheduled_from_appointment_id` links, not a
  re-pointed FK.
- The new slot must belong to the **same affiliation** (Part 35.11's 404),
  which also means a doctor can never move a patient onto another provider's
  calendar.
- The response is a discriminated union on `status`: `HELD` (patient) or
  `CONFIRMED` (provider). The patient route's arm is unchanged.
- A new outbox event, `AppointmentRescheduledByProvider`, is emitted instead
  of `AppointmentHeld` — the patient did not ask for this and needs telling.

### 49.10 Frontend reconciliation (`med-super`)

The seven invented routes are gone from the client. `provider_dashboard`'s
data layer was rebuilt against the real contract:

- `Appointment` (with its fabricated `medId`/`locationStatus` and a `pending`
  status that never existed) → `DoctorAppointment`, and the accept/reject
  queue → cancel/reschedule. A real appointment is already `CONFIRMED` when
  the doctor first sees it, so there was never anything to "accept".
- `ClinicSettings` (one hardcoded clinic with an `email` column no clinic
  table has) → `DoctorClinic[]`.
- `{working_days: [...]}` → `DoctorScheduleTemplate[]`, which can finally
  express per-branch plans, slot length, buffer and the branch timezone.
- `UploadAvatarUseCase` deleted — dead code pointing at `/v1/provider/avatar`.
- New localization block `provider_dashboard.*` in both `en.json` and
  `ar.json` (kept symmetric), rather than extending the feature's known
  hardcoded-string debt.
- `providerFailureMessage` maps 401/403/404/409/422 and the named business
  codes to distinct user-facing strings; no raw exception text reaches the UI.
- Mock handlers now mirror the real routes, statuses and error codes,
  including the 409 optimistic-lock path and both date bounds — so "works
  against mocks" finally implies something about the real backend.

### 49.11 Verification

Backend, against real Docker Postgres + Redis: `npm run build` ✅,
`npm run lint` ✅ (0 errors), `npm test` 103/105 suites ✅,
`npm run test:e2e` **4/4 suites, 91/91 tests** ✅ — including a new
`test/doctor-dashboard.e2e-spec.ts` (47 tests) covering the full journey with
two doctors at two clinics, every cross-tenant 404, the 409 lock, concurrent
provider cancels, and explicit no-regression checks on the patient and Admin
surfaces.

Frontend: `flutter analyze` 0 errors ✅, `flutter test` 509 passing ✅,
`dart run build_runner build` ✅.

Two **pre-existing** backend unit failures remain, both unrelated and outside
this work: `PrescriptionsModule` injects `MEDIA_STORAGE` but imports only
`[AuditModule]` (it works in the real app because `MediaStorageModule` is
`@Global()`, but any isolated test module that pulls `PrescriptionsModule` in
fails), and one `upload-prescription` assertion about `notes`. Five
pre-existing frontend failures remain, all in the `BLOCKED` `lab_booking`
feature, from the documented `intl` 12h-format change.

Environment note: the local dev Postgres had never had the PostGIS extension
enabled despite running the `postgis/postgis` image, so
`doctor-search.repository.integration.spec.ts` had always failed here.
`CREATE EXTENSION postgis` fixes it; no migration creates it, which is worth
knowing before trusting a "the suite was already red" claim in this repo.

---

## PART 50 — Laboratory: Freeform (Image-Based) Quoting, Not Pharmacy-Style Transcription (2026-09-05)

The user flagged a real production bug via a `medsuper-laboratory-dashboard`
screenshot: every order arriving through the patient-facing flow (Part 47's
2026-09-05 Flutter integration, which only ever sends `prescriptionId` — no
`test_catalog` read endpoint exists for patients to pick `testCodes`) showed
"طلب غير مكتمل — بروشتة بدون تحاليل مسجلة" and could never be quoted. Root
cause: `SubmitLabQuoteUseCase` called `assertHasItems`, requiring at least
one `LabOrderItem`, and Part 47 itself had already flagged — but left
unresolved — that no endpoint existed anywhere to add items to an
already-created order ("transcription... has no method anywhere in the
dashboard's own service interface"). So the only real order-creation path
led to a state that could never progress.

**The deeper problem wasn't the missing endpoint — it was the model.** This
whole design mirrored `pharmacy-fulfillment`'s prescription flow: a
pharmacist must transcribe a doctor's prescription into exact, safety-checked
drug-catalog items before pricing, because getting a drug/dosage wrong is a
safety issue. A lab referral image carries no equivalent risk — it is
informational input for a human price+ETA judgment call, not a document
requiring item-by-item catalog transcription. Confirmed with the user
(explicit choice over the alternative of building the missing
"transcribe-to-catalog-items" endpoint instead): a freeform order prices as
one flat quote with **no registered items at all**, exactly how it already
prices a catalog-based (`testCodes`) order — one total, one appointment
instant, prep instructions — just without the per-item breakdown underneath.

1. **`SubmitLabQuoteUseCase`**: the `assertHasItems` gate is gone (deleted
   from `lab-order.rules.ts` — its only call site). The presentational
   per-item price split (`unit_price = totalPrice / items.length`) is now
   skipped entirely when `items.length === 0`, instead of dividing by zero.
   Catalog-based orders are byte-identical to before.
2. **`LabResultDocument.item_id` is now nullable** (`prisma/migrations/
   20260905180000_make_lab_result_item_optional`, applied via `prisma
   migrate deploy` against a real local Postgres this pass — `prisma migrate
   dev` still refuses non-interactively per the documented workaround, but a
   real DB was available this time so the migration was generated with
   `prisma migrate diff` and hand-filed rather than guessed). Postgres
   treats multiple `NULL`s as distinct under the existing `@unique`
   constraint, so a freeform order can carry more than one order-level
   result (e.g. several report pages).
3. **`RecordResultUseCase`** branches on whether `itemId` is present.
   Present: unchanged per-item path. Absent: verifies the order genuinely
   has zero registered items (422 `LAB_ORDER_ITEM_ID_REQUIRED` otherwise —
   omitting `itemId` on a catalog-based order is a caller bug, not a
   freeform order), then creates an order-level `LabResultDocument`
   (`item_id: null`) and flips `IN_ANALYSIS --> RESULTS_READY` on the first
   such result — there is no per-item completeness to wait for. Additional
   freeform results can still be recorded once `RESULTS_READY` (same
   `assertStatusIn` gate as the per-item path), without re-flipping status.
4. **Nothing else needed to change.** `start-analysis.use-case.ts` never
   touched items (only order status + custody events). `set-critical-flag`
   and `record-result-delivery` already operate on `LabResultDocument` rows
   directly (`findById`/`findByOrderId`), never through `LabOrderItem` — so
   both already worked correctly for an itemless order with zero changes.
   `CreateLabOrderUseCase` needed no change either: it already allowed
   creating a `prescriptionId`-only order with zero items, the bug was
   entirely downstream at quote/result time.

**Verification**: `npx tsc --noEmit` ✅, `npm run build` ✅,
`eslint src/modules/laboratory src/shared/core/errors/error-messages.ar.ts`
✅ (0 errors), `jest src/modules/laboratory` 21/21 suites, 100/100 tests ✅
(new freeform-path cases added to `submit-lab-quote.use-case.spec.ts` and
`record-result.use-case.spec.ts`). Full `jest` run: 3 pre-existing failures
unrelated to this change (`error-messages.ar.spec.ts`'s two pre-existing
unmapped codes `CONTEXT_NOT_AVAILABLE`/`PHARMACY_ORDER_NOT_OUT_FOR_DELIVERY`,
and the two pre-existing `prescriptions`/`pharmacy-fulfillment` failures
Part 49 already flagged — confirmed pre-existing here via `git stash`, not
introduced by this pass). Migration applied and verified against the real
local Docker Postgres (`docker-compose.yml`), not hand-waved.

---

## PART 51 — Provider Clinical Requests: Prescriptions + Lab Orders, Phase 1 Domain Foundation (2026-09-19)

A prior discovery pass (outside this repo's own history — no File 10/11 line
ever specified this feature) established the target shape: `DOCTOR`/
`CLINIC_STAFF` (a doctor's assistant) originating a `Prescription` or
`LabOrder` on behalf of a patient, reusing the existing `Prescription -->
PharmacyOrder` and `LabOrder` pipelines verbatim — never a second
pharmacy/lab entity, queue, or state machine. This Part records what Phase 1
(domain/backend foundation only — no controllers, no Flutter) actually
built, and why each call landed where it did. Branch:
`feat/provider-clinical-requests` off `main` (`b8d560d`).

### 51.1 — Schema: additive only, no new state machine

`Prescription` (`prisma/schema/prescriptions.prisma`) gains, all nullable:
`created_by_user_id`, `created_by_role` (`RoleContextType`), `appointment_id`
(→ `Appointment`, **not** the postponed `Encounter` — see 51.3),
`decided_by_user_id`, `approved_at`, `rejected_at`, `rejection_reason`. No
new `origin`/`source`-style enum: `PrescriptionSource.DOCTOR_ISSUED` already
distinguishes provider- from patient-originated; DOCTOR vs. `CLINIC_STAFF`
is fully captured by `created_by_role`/`created_by_user_id` next to the
existing prescriber `doctor_id`, without duplicating a fact the schema
already tracks.

`PrescriptionStatus` gains one native-enum value: `PENDING_DOCTOR_APPROVAL`,
for a `CLINIC_STAFF`-prepared, unsigned draft. Deliberately **not** a
separate boolean/side-column: `GetAcceptedPrescriptionForOrderUseCase` (the
sole gate into `PharmacyOrder` creation) and the pharmacy-staff review queue
both filter on `status IN (ACCEPTED, QUALITY_CHECK_PASSED)` /
`status = QUALITY_CHECK_PASSED` — putting the new state in that same column
means it fails closed at every existing read site by construction, with zero
new checks added to those use-cases. A side column would have been a silent
leak vector for exactly the row the prompt said a patient must never see as
active.

`LabOrder` (`prisma/schema/laboratory.prisma`) gains, all nullable:
`doctor_id` (→ `User.id` — see 51.2 on the FK inconsistency this
deliberately matches), `created_by_user_id`, `appointment_id`. No `origin`
column either: `LabOrder` never had a `source`-style enum to mirror, so
provider-origin is derived as `doctor_id IS NOT NULL` — one less column, one
less place for the two facts to drift apart.

Both models get one new index each backing the doctor's own "my requests /
pending my approval" query: `Prescription.@@index([doctor_id, status])`,
`Prescription.@@index([created_by_user_id])` (an assistant's own drafts),
`LabOrder.@@index([doctor_id, status])`. Migrations:
`20260919111831_provider_clinical_requests_foundation` (the additive columns
+ enum value + indexes + FKs, all `ON DELETE SET NULL`, zero backfill needed
— every new column is nullable and every existing row is unaffected),
`20260919112826_rename_prescription_approved_by_to_decided_by` +
`20260919112846_rename_prescription_decided_by_fkey` (a same-session rename,
`approved_by_user_id` → `decided_by_user_id`, done before any row ever used
it: one column records the doctor's decision on **either** outcome —
approve or reject — never both `approved_at` and `rejected_at` set
together, and "approved by" was the wrong name for a rejection).

### 51.2 — `Prescription.doctor_id`/`LabOrder.doctor_id` reference `User.id`, not `Doctor.id`

`ResolveDoctorScopeUseCase` (`provider-directory`) — the codebase's one
doctor-scoped ownership primitive, already reused by
`scheduling-appointments`/`CreateClinicStaffAppointmentUseCase` — returns
`doctorId` as `Doctor.id`. Neither `Prescription.doctor_id` nor the new
`LabOrder.doctor_id` uses that; both are `User.id`, matching
`Prescription.doctor_id`'s own pre-existing convention (a `User` FK, not a
`Doctor` FK — confirmed by reading its existing `@relation("DoctorPrescriptions", ..., references: [id])`
against `users`). `DoctorScope` gained a new `doctorUserId` field
(`doctor.user_id`, resolved once, for both the `DOCTOR`-direct and
`CLINIC_STAFF`-provisioning-doctor paths) specifically so every provider
clinical-requests call site writes the right FK without re-deriving it.
Note for whoever touches this next: the postponed `Encounter.doctor_id`
uses `Doctor.id` instead — an existing inconsistency in this codebase, not
one introduced or resolved here.

### 51.3 — `appointment_id`, not `encounter_id`

Both new models link to `Appointment` (File 11 05.5's MVP model, carrying
`visit_status`), never to `Encounter` — `encounter-emr` remains POSTPONE
with a dead FK (`Prescription.encounter_id` has always pointed at a table
nothing populates). Linking is optional and, when supplied, is validated by
reusing `scheduling-appointments`' existing `GetDoctorAppointmentUseCase`
(same doctor-scope + patient ownership check the Doctor Dashboard's own
appointment detail route uses) rather than a new appointment-ownership
check — the only new piece needed was exporting that use-case (previously
controller-only) from `SchedulingAppointmentsModule`.

### 51.4 — The doctor↔patient relationship check

There is no dedicated relationship table. `AssertPatientInDoctorScopeUseCase`
(new, `scheduling-appointments/application/`) defines it once: the patient
must have ≥1 `Appointment` under one of the caller's own `affiliationIds`
(server-resolved from the JWT via `ResolveDoctorScopeUseCase`, never
client-supplied). A non-relationship 404s (`NotFoundError('Patient', ...)`),
hiding existence from a doctor/assistant probing an arbitrary patient id —
the same convention `ResolveDoctorScopeUseCase`/
`CreateClinicStaffAppointmentUseCase` already use for cross-tenant ids.
`AR_RESOURCE_NAMES` gained a `Patient: 'المريض'` entry, previously missing
even though `CreateClinicStaffAppointmentUseCase` already threw this
exact `NotFoundError` (a pre-existing, harmless gap — it degraded to the
generic "العنصر المطلوب غير موجود" noun — fixed in passing, not scope creep,
since this Part's own new throw sites made the gap visible).

### 51.5 — Two flows, deliberately different shapes

**Prescriptions** (`create-provider-prescription.use-case.ts`): `DOCTOR`
creates and signs in one step — `status: ACCEPTED` immediately, same value
`GetAcceptedPrescriptionForOrderUseCase` already reads, so the row is
already compatible with the existing patient-initiated `PharmacyOrder` path
with zero pharmacy-side code changes (the **patient** still creates the
`PharmacyOrder` itself, picking their own branch — a doctor has no
`pharmacyBranchId`/`lat`/`lng` to supply, and inventing a default would be
exactly the invention the brief forbade). `CLINIC_STAFF`, gated by the new
role-wide `prescriptions:create:assistant` permission, can only ever
*prepare* — `status: PENDING_DOCTOR_APPROVAL` — via
`ApproveProviderPrescriptionUseCase`/`RejectProviderPrescriptionUseCase`
(`DOCTOR`-only, must be the named `doctor_id` on the draft, 404 otherwise —
an assistant can never self-sign, and a wrong doctor cannot even confirm the
draft exists).

Items are written via the *existing*
`PrescriptionItemRepository.createManySuggested` (its OCR-suggestion writer)
— same DB shape (`drug_name_free_text`/dose/frequency/duration/quantity,
`drug_code` always null), reused as-is rather than duplicated, because a
doctor-typed item and an OCR-suggested item are the same kind of row for
this trigger's purposes. **Known DB-level friction, documented not
worked around**: the `prescription_items` trigger (File 10 §7.3) rejects
any `drug_code` write without a prior `prescription_reviews` row, and a
doctor-typed prescription never gets one (that review kind is
pharmacist-specific) — so a provider-issued item can never carry a real
`drug_code`, only free text. Exempting `source = DOCTOR_ISSUED` from the
trigger is the semantically cleaner fix but modifies an existing DB object;
left as a flagged follow-up, not done silently in this pass.

**Lab orders** (`create-provider-lab-order.use-case.ts`): no sign-off gate
at all — both `DOCTOR` and an authorized `CLINIC_STAFF`
(`lab-orders:create:assistant`) create straight into `REQUESTED`, per the
prompt's own conservative rule (prescribing needs a stronger gate than
ordering a test). `LabOrder.lab_branch_id` is `NOT NULL` — unlike pharmacy's
broadcast-to-several-branches model, a provider caller must name one
`VERIFIED` branch directly, exactly like the existing patient-facing
`CreateLabOrderUseCase`. No default/nearest-branch invention.

Both use-cases reuse `ListStaffByContextUseCase` for the same
one-event-per-recipient `LAB_STAFF`/audit fan-out their patient-facing
siblings already use, and the laboratory module's own closed
`CustodyEventType` vocabulary (`encodeCustodyAction('REQUEST_RECEIVED')`,
`custody-action.util.ts`) rather than inventing a new audit action string —
who created the order is on the row and on `audit_logs.actor_user_id`, not
encoded into the action name.

### 51.6 — Permissions: role-wide, with a named limitation

`@Permissions()`/`role_permissions` existed as pure scaffolding before this
pass — zero rows, zero call sites anywhere in this codebase. Two new
role-wide codes (`prescriptions:create:assistant`,
`lab-orders:create:assistant`, module/action-named per the decorator's own
`prescriptions:review`-style convention) are seeded onto `CLINIC_STAFF` in
`src/db/seed.ts`, the same idempotent-upsert pattern `rolesData` already
uses. **Named limitation, not silently assumed away**: permissions are
resolved once at token issuance (`TokenService`, from `role_code`) and
embedded in the JWT (File 12 Part 07) — every `CLINIC_STAFF` membership
gets the same capability (there is no per-assistant grant/revoke table),
and a grant/revoke would not take effect for an already-issued token until
its next refresh. A per-assistant flag on `ClinicStaffAssignment` would fix
both, but is a new product decision (which assistants get which clinical
powers, independent of which branches they're assigned to) that this pass
does not make unilaterally.

Authorization is layered, not permission-only: the permission code is a
capability gate; `ResolveDoctorScopeUseCase` (identity + branch scope) and
`AssertPatientInDoctorScopeUseCase` (the relationship check) are what
actually stop horizontal access (cross-doctor, cross-clinic, unrelated
patient) — tested against those, never against `actor.permissions` alone.

### 51.7 — A cross-module coupling cost, and how it was resolved

`PrescriptionsModule`/`LaboratoryModule` now import
`SchedulingAppointmentsModule` (for `AssertPatientInDoctorScopeUseCase`/
`GetDoctorAppointmentUseCase`) in addition to their pre-existing
`ProviderDirectoryModule` import — the same "import the whole module for a
couple of exported services" shape already used everywhere else in this
codebase (e.g. `LaboratoryModule` already imports all of `PrescriptionsModule`
for one summary use-case). No new circular-import risk: neither module
imports `PrescriptionsModule`/`LaboratoryModule` back.

The real cost surfaced in
`pharmacy-fulfillment/infrastructure/pharmacy-order-workflow.integration.spec.ts`
— a hand-assembled `Test.createTestingModule` that imports
`PharmacyFulfillmentModule` (→ `PrescriptionsModule`, pre-existing) but not
the full `AppModule`. Because `PrescriptionsModule` now also pulls in
`SchedulingAppointmentsModule`, Nest tried to instantiate
`ProcessPaymentWebhookUseCase`, which needs the `@Global()`
`WebhookEventRepository` (`shared/core/webhooks/webhook-event.module.ts`) —
global only within a compiled graph that actually imports its module
somewhere, which this narrow test never did. Fixed by adding
`WebhookEventModule` to that test's `imports` array, the same "list every
transitively-needed infra module by hand" pattern the test file already
uses for `RedisModule`/`MediaStorageModule`/etc. — not a workaround, a real
missing dependency made visible by a real new one. Confirmed via a
disposable `git worktree` of `main`: every other integration/e2e spec in
this repo either bootstraps the full `AppModule` (unaffected) or never
transitively reaches `SchedulingAppointmentsModule` (unaffected); this was
the only one.

### 51.8 — Verification

`npx prisma validate` ✅, migrations applied to the real local Postgres
(`prisma migrate deploy`, `prisma migrate status` → up to date), `npx tsc
--noEmit` ✅, `npm run build` ✅, `npm run lint` ✅ (0 errors, 3 pre-existing
warnings in files this pass never touched). `jest --runInBand`: **145/145
suites, 736/736 tests**, including the real-Postgres
`pharmacy-order-workflow.integration.spec.ts` (17/17 — full pharmacy
lifecycle, concurrency races, and IDOR checks, unchanged) and
`prescription-drug-code-trigger.integration.spec.ts` (unchanged, still
enforces the trigger from 51.5). New coverage: `create-provider-prescription`,
`approve-provider-prescription`, `reject-provider-prescription`,
`create-provider-lab-order`, `assert-patient-in-doctor-scope` use-case specs
(mock-based, following the `create-clinic-staff-appointment.use-case.spec.ts`
pattern), plus two new cases on `resolve-doctor-scope.use-case.spec.ts`
covering `doctorUserId`. `error-messages.ar.spec.ts`'s source-tree scan also
caught (and this pass fixed) two **pre-existing** unmapped codes from the
2026-09-18 visit-status-window merge (`VISIT_STATUS_TOO_EARLY`,
`VISIT_STATUS_OUTSIDE_APPOINTMENT_WINDOW`) alongside this pass's own two
(`PRESCRIPTION_NEEDS_ITEMS`, `APPOINTMENT_PATIENT_MISMATCH`) — left unmapped
would have been a real (if narrow) gate-9 regression to ship alongside this
work, however unrelated in origin.

`npm run test:e2e --runInBand`: 2 pre-existing failures, confirmed via a
disposable `git worktree` of `main` (`E:/.tmp-main-verify`, deleted after
use) reproducing byte-for-byte identically with zero code from this pass
present — both are `Date.now() + 24h`-scheduled appointment fixtures hitting
the 2026-09-18 visit-status-timing-window gate (`VISIT_STATUS_TOO_EARLY`)
that the fixtures were never updated for; `doctor-dashboard.e2e-spec.ts`'s
"unrelated branch" 404-vs-400 has the same root shape. Not introduced,
not fixed, by this pass — flagged here rather than silently left
unmentioned.

### 51.9 — What Phase 1 deliberately does not include

No controllers, no DTOs, no `@Roles()`/`@Permissions()`-decorated HTTP
routes (Phase 2). No batch/multi-patient creation (Phase 2). No Pharmacy/
Laboratory Admin display changes (Phases 3–4). No Flutter (Phase 5). No
notification wiring beyond emitting outbox events in the same shape every
other module already uses (`ProviderPrescriptionCreated`,
`ProviderPrescriptionPendingApproval`, `ProviderPrescriptionApproved`,
`ProviderPrescriptionRejected`, `ProviderLabOrderCreated` — all currently
unconsumed, same "quiet backlog until a handler registers" state
`UserRegistered`/`UserLoggedIn` have been in since Phase 1 of identity-auth).

### 51.10 — Follow-up implementation status (2026-09-23)

This section supersedes the Phase-1-only status statements in 51.5, 51.8, and 51.9; those sections remain as the rationale for the original foundation, not current completion claims.

- Added provider prescription create/list/detail and supervising-doctor approve/reject APIs. Assistant-prepared prescriptions remain `PENDING_DOCTOR_APPROVAL`; patient-facing prescription reads now hide that state. Approval/rejection require the expected version and remain scoped to the supervising doctor. Provider-scoped detail/list responses expose `decidedByUserId` alongside the existing decision timestamps/reason for attributable approval history.
- Added `POST /v1/pharmacy-orders/provider`, which accepts only the approved provider prescription and creates the existing `PharmacyOrder` + item rows + branch broadcasts. It does not add a pharmacy queue or staff action model. Medication requests are a two-step provider flow (prescription first, pharmacy submission after sign-off).
- Added provider lab create/list/detail through the existing `LabOrder`/branch queue, plus `GET /v1/lab-orders/catalog`. The catalog endpoint reads values already upserted by `src/db/seed.ts`; branch selection reuses `/v1/lab-branches/search`. The staff detail response now includes a patient/provider origin marker.
- Added transactional outbox templates for provider prescription events, provider lab creation and lab quote/rejection status, and provider-pharmacy creation/fulfillment status. Existing outbox delivery remains asynchronous; notification delivery failure cannot roll back the order transaction. Not every intermediate laboratory custody action emits a notification; only meaningful quote/reject/result events are targeted.
- Assistant permissions remain role-wide seeded permissions (`prescriptions:create:assistant`, `pharmacy-orders:create:assistant`, `lab-orders:create:assistant`) embedded in the existing auth token model. Do not describe them as per-assistant configurable.
- Verification in this continuation: backend TypeScript build passed; lint passed with 3 existing warnings; 12 focused backend suites passed, 89/89 tests; all non-integration unit suites passed, 139 suites/716 tests. The real-Postgres pharmacy workflow integration suite passed 17/17, including status transitions, duplicate/stale writes, and branch IDOR checks. The lab dashboard lint had 0 errors/6 existing warnings and production build passed after restoring its already-declared Firebase dependency to `node_modules`; Flutter focused tests passed 4/4, targeted analysis had no issues, `git diff --check` and AR/EN JSON parse checks passed.
- **Local database routing note:** host port 5432 belongs to the separate DARB Postgres service; the MedSuper Compose container was not published to the host. To avoid touching DARB, the MedSuper container was temporarily exposed at `127.0.0.1:5433` using its existing named volume. Its role password was aligned to the value already declared in MedSuper `.env` and `docker-compose.yml`. The additive `20260923120000_provider_pharmacy_order_origin` migration then applied successfully, and Prisma reports all 31 migrations up to date. No MedSuper data was reset or deleted.
- Remaining gates: Flutter currently covers one patient per operation; no multi-patient selection/batch workflow is implemented. The real-backend provider-specific create→dashboard→status smoke scenarios are not yet demonstrated; the existing pharmacy operational lifecycle was verified separately. Push notification delivery to active patient/provider devices, SMS/email, and deployment are not claimed. Restore the regular MedSuper Compose container state and remove the temporary compose file after final checks.

### 51.11 — Provider multi-patient batches (2026-09-23)

`POST /v1/prescriptions/provider/batch` and `POST /v1/lab-orders/provider/batch`
accept 1–50 patient-specific requests under the same existing provider RBAC
and idempotency middleware as their single-patient counterparts. An
`Idempotency-Key` header is mandatory for every provider clinical write:
single and batch prescription/lab creation, assistant-prescription approval
or rejection, and provider submission into the pharmacy queue. The server
first resolves the provider scope once, then independently validates every
patient relationship (and each optional appointment/prescription/branch/test
reference) before opening a single transaction. Any invalid or unauthorized
selection fails the whole submission before it writes a clinical request.

Inside that transaction, each selected patient gets an independent
`Prescription` or `LabOrder`, item rows, audit log, and transactional-outbox
events. A generated `batch_id` is stored only as nullable grouping metadata
and returned alongside one result per patient; it is not a shared clinical
request, a fulfillment unit, an authorization scope, or a visibility key.
Duplicate patient selections are rejected. Assistant-created medication rows
remain independently `PENDING_DOCTOR_APPROVAL`, so every prescription in the
batch must be signed by its supervising doctor before it can be submitted to
the existing pharmacy queue. Lab rows preserve their existing direct
`REQUESTED` transition and enter their individually chosen branch queues.

### 51.12 Laboratory test catalog removed by product decision (2026-09-25)

The product has no patient- or provider-selectable laboratory test catalog.
Laboratory orders are created from uploaded referral images only. The
`GET /v1/lab-orders/catalog` route, `testCodes` write fields, `TestCatalog`
seed/table, and catalog-dependent client surfaces are removed. Existing
per-order analysis names and result links are preserved by migrating each
legacy item into a `test_name` snapshot before dropping the catalog table.
This decision supersedes the earlier test-catalog assumptions in Parts 47,
50, and 51; `LabOrderItem` remains solely for historical item/result rows.

---

## PART 54 — OTP SMS Provider: SMS Misr (resolves `DEC-003`, 2026-09-30)

**BeOn option (2026-11-30).** BeOn is an explicit alternative for OTP delivery
only. `SMS_PROVIDER=beon` requires `BEON_OTP_TOKEN` from the BeOn organization;
the SMS Inbox webhook URL and its credential are not used. The adapter sends
the existing code as a string in `custom_code` with `type: sms`. The
backend's OTP verification, expiration, rate limits, purposes, and API
contracts are unchanged. SMS Misr remains available and existing deployments
do not change unless configuration changes. See [BeOn's OTP API](https://v3.api.beon.chat/docs/api#/operations/otpControllerV4.send).

Before enabling, configure an approved OTP template and sender in BeOn, with
Arabic as the account default if required, and verify real staging delivery
with synthetic accounts for login/signup, password reset and account deletion.
The BeOn endpoint uses the account OTP template, not our free-text OTP wording;
check branding and wording for all three purposes before rollout. Store the
token in Secret Manager, not in Flutter, logs, or Git. An API acknowledgement
is not a device delivery receipt. Do not automatically retry on a timeout.


**Decision.** SMS Misr's OTP API sends **OTP SMS only**: login/signup OTPs
(`POST /v1/auth/otp/request`) and password-reset OTPs
(`POST /v1/auth/password/forgot`). No other notification sends SMS. File 10's
earlier recommendation (Firebase Phone Auth + Unifonic/Vonage) is superseded.
Twilio was integrated first and then replaced the same day: Twilio offers no
trial in Egypt, and its published Egypt rate ($0.3959 per SMS) is roughly
20× SMS Misr's (≈1 EGP per SMS in its smallest package, cheaper with volume).

**One template (user decision).** SMS Misr's OTP API only sends
pre-approved templates, so the wording is fixed on SMS Misr's side, not in
our code. One template covers both login/signup and password reset
(`SMSMISR_OTP_TEMPLATE`). `OtpSenderPort.send` still receives the `purpose`
(the dev logging sender prints it), but the template path ignores it.

**Free-text fallback until the template is approved (2026-10-01).** Sender
and template approval need company documents (delegation letter,
commercial register, tax card), and a client demo was needed before then.
While `SMSMISR_OTP_TEMPLATE` is unset, `SmsMisrOtpSender` sends the code
through SMS Misr's SMS API (`POST /api/SMS/`, `language=2`, success
`1901`) instead. The text comes from `domain/otp-message.util.ts`, which
words login and reset differently and keeps both within one 70-char UCS-2
segment. Setting the template token switches to the OTP API with no code
change. The account's built-in "Test Sender" token works **only in the test
environment**. On 2026-10-01 it returned `1901` there (and `1905` for an
invalid mobile), but a live send returned `1904` (invalid sender). Real
delivery therefore needs the approved `MedSuper` sender token.

**We still own the codes.** The backend keeps generating, argon2-hashing,
expiring, and attempt-limiting codes (`otp_requests`, File 10 §2.3).
SMS Misr's `otp` field only receives our code to put into the template. The
`requestId` contract, the "5 attempts then lock" rule, and the
`PASSWORD_RESET` verify-then-reset flow are unchanged.

**Shape.**
- `src/shared/kernel/sms/sms-misr.client.ts` (global `SmsModule`) is the only
  class that calls SMS Misr. It sends `POST https://smsmisr.com/api/OTP/`,
  form-urlencoded, with `environment` (`2` = test, `1` = live), `username`,
  `password`, `sender`, `mobile`, `template`, and `otp`. It uses plain
  `fetch` with a 10 s timeout, no SDK.
- Success is response code `4901`. Any other code surfaces as
  `502 GATEWAY_UNAVAILABLE`, with the code and its meaning in the log line.
  Neither the OTP nor the credentials are ever logged.
- Confirmed against the real API on 2026-09-30: `/api/Balance/` accepts
  `POST` only (not `GET`); `4903` means bad credentials; `4909` means an
  invalid template, and the template is checked before sender and mobile.
- `mobile` is our E.164 number without the `+` (`201XXXXXXXXX`). This still
  has to be confirmed on the first real send with an approved template.
- `identity-auth` binds `OTP_SENDER` through a factory keyed on
  `SMS_PROVIDER`: `smsmisr` binds `SmsMisrOtpSender`, and unset, empty, or
  `logging` binds the dev-only `LoggingOtpSender`.
- `notifications` stays on the dev-only `LoggingSmsSender` in every
  environment (user decision, 2026-09-30: SMS is for OTP only, to keep SMS
  spend to OTP). The `SMS` channel on `AppointmentConfirmed`,
  `AppointmentCancelled`, and `CriticalLabResult` is therefore logged, not
  delivered; `PUSH` still delivers. Changing this is a spending decision, not
  a bug fix.

**Config.** `SMS_PROVIDER`, `SMSMISR_ENVIRONMENT` (`test` by default or
`live`), `SMSMISR_USERNAME` and `SMSMISR_PASSWORD` (the console's API
credentials, not the login), `SMSMISR_SENDER` (the Sender Token), and
`SMSMISR_OTP_TEMPLATE` (optional; unset means the free-text fallback).
- Selecting `smsmisr` without the username, password, and sender fails at
  boot in every environment.
- Production refuses to boot unless `SMS_PROVIDER=smsmisr` and
  `SMSMISR_ENVIRONMENT=live`, because the test environment delivers nothing.

**Operational prerequisites (outside code).**
- Get the sender name and the OTP template approved in the SMS Misr console.
  Live sends fail until both are approved.
- Keep the balance topped up. When it runs out, OTP requests fail with
  `502` until someone recharges.
- The per-phone Redis limit (3 per 10 min) is the only defence against SMS
  pumping, and every request costs balance. Watch spend in the SMS Misr
  console.

**Not changed.** Delivery reports (DLR) aren't consumed. A send counts as
done once SMS Misr returns `4901`.

---

## PART 55 — Mobile Wallet Moves to Fawry MWALLET (Request-to-Pay); Numeric Fawry Merchant Reference (2026-10-05)

> **Mobile-wallet routing superseded by Part 57 (2026-12-07):** `MOBILE_WALLET`
> is on Paymob again. The numeric Fawry merchant reference still applies to
> `FAWRY`.

**Decision (user, 2026-10-05).** `MOBILE_WALLET` moves from Paymob to
FawryPay's MWALLET Request-to-Pay. `CARD` stays on Paymob (including wallet
top-up, which is card-only). `FAWRY` (PayAtFawry) is unchanged. Paymob is now
card only, so `PAYMOB_INTEGRATION_ID_WALLET` and the unused
`PAYMOB_INTEGRATION_ID_FAWRY` were removed from config and `.env.example`.

**Supported online methods after this Part:**

| Method | Gateway | Patient completes it by |
|---|---|---|
| `CARD` | Paymob | Hosted card iframe (`redirectUrl`) |
| `FAWRY` | FawryPay, PayAtFawry | Paying the `referenceCode` at an outlet or in myFawry |
| `MOBILE_WALLET` | FawryPay, MWALLET R2P | Approving the push in their wallet app; no redirect |

**MWALLET contract (developer.fawrystaging.com, "Mobile Wallet Payment").**
- `POST /ECommerceWeb/api/payments/charge`. This is a different path from
  PayAtFawry's `/ECommerceWeb/Fawry/payments/charge`.
- Body: `paymentMethod: "MWALLET"`, `debitMobileWalletNo` (local format
  `01XXXXXXXXX`), plus the same fields as PayAtFawry: merchantCode,
  merchantRefNum, customerMobile, customerEmail, amount, currencyCode,
  language, chargeItems, paymentExpiry, description.
- Signature: SHA-256(merchantCode + merchantRefNum + customerProfileId("") +
  "MWALLET" + amount(2dp) + debitMobileWalletNo + secureKey).
- Sending `debitMobileWalletNo` selects Request-to-Pay. QR (no number,
  `walletQr` in the response) is deliberately not implemented.
- No wallet-provider field is sent: Fawry routes by number. The API's old
  `walletProvider` field is accepted and ignored, because the global
  `ValidationPipe` rejects unknown fields and older app versions still send it.
- A charge response is a failure unless it has a `referenceNumber` and, when
  present, `statusCode === 200`. Fawry reports business errors (e.g. 9946)
  inside an HTTP 2xx.

**Numeric `merchantRefNum`.** Fawry documents `merchantRefNum` as an Integer,
so our UUID `PaymentAttempt.id` is no longer sent to Fawry by either Fawry
method.
- New column `payment_attempts.fawry_merchant_ref_num BIGSERIAL NOT NULL
  UNIQUE` (migration `20261005120000_add_fawry_merchant_ref_num`). It's
  assigned by a Postgres sequence on insert: race-free, no app-side generator,
  and backfilled for existing rows.
- It is a dedicated indexed column rather than `metadata`, because the
  webhook must resolve it by unique lookup (`gateway_reference` has no index).
- Mapping: `PaymentAttempt.id` (UUID, internal) ↔ `fawry_merchant_ref_num` ↔
  Fawry `merchantRefNum` / webhook `merchantRefNumber`.
- `FindPaymentByGatewayReferenceUseCase.execute(tx, ref, provider)`: for
  `fawry` with an all-digit ref it looks up `fawry_merchant_ref_num`;
  otherwise it uses `gateway_reference`. That covers Paymob, and Fawry
  attempts created before this Part, which were sent the UUID.
- The adapter refuses a non-numeric `merchantReference` outright, so a UUID
  can never reach Fawry.

**Webhook signature fix.** The notification signature used to format *every*
numeric field to two decimals. With numeric merchant refs that would turn a
JSON `1002` into `"1002.00"` and reject every genuine notification. Only
`paymentAmount` and `orderAmount` are formatted to 2dp now, per Fawry's
formula; all identifiers are used as sent.

**Lifecycle for `MOBILE_WALLET`.** The rules are the same as `FAWRY`, all
through `FawryGatewayPort`:
- The hold window stays 10 minutes, and `paymentExpiry` carries it to Fawry.
- An unpaid request is cancelled on hold expiry via `cancelUnpaidOrder`, best
  effort. Fawry's docs don't say whether this applies to MWALLET orders; a
  refusal is logged, and `paymentExpiry` plus the auto-refund are the backstop.
- A success that arrives after the hold expired is auto-refunded via Fawry's
  `refund`, keyed off Fawry's `referenceNumber` stored in
  `PaymentAttempt.metadata`.
- Paid status only ever comes from a signature-verified notification with
  `orderStatus = PAID`. The charge call's 200 never marks anything paid, and
  `webhook_events` deduplication is unchanged.

**Validation.** `walletMobileNumber` is required for `MOBILE_WALLET`, matching
`^(?:\+20|0)1[0125]\d{8}$`, and is normalized to `01…` for Fawry.
`billingData` is required only for `CARD`; it's accepted and ignored for the
Fawry methods and never forwarded. Fawry customer mobiles are sent in local
format too (both Fawry methods).

**To confirm with the Fawry merchant account.**
- MWALLET is enabled on the merchant code.
- Integer `merchantRefNum` is accepted for PayAtFawry too.
- Whether `cancel-unpaid-order` applies to MWALLET orders.
- The server-notification URL is set to `/v1/webhooks/payments/fawry`.
- Staging test wallet numbers.

---

## PART 56 — OTP Provider: Authlie Voice Call (replaces SMS Misr, `DEC-003`, 2026-11-08)

> **Reverted (2026-12-07, user decision):** OTP is back on the `staging`
> implementation (Part 54: SMS Misr or BeOn behind `OtpSenderPort`,
> `SMS_PROVIDER`). The Authlie code was removed. Kept: migration
> `20261108120000_otp_provider_request_id` (nullable `code_hash` plus an unused
> `provider_request_id`), because it may already be applied. `validateOtpCode`
> and `VerifyOtpUseCase` treat a NULL `code_hash` as a wrong code. The rest of
> this Part is history.

**Decision (user, 2026-11-08).** Authlie delivers login/signup OTPs
(`POST /v1/auth/otp/request`) and password-reset OTPs
(`POST /v1/auth/password/forgot`) by **voice call**. It replaces SMS Misr
(Part 54), whose code was removed. Scope is unchanged: OTP only.
Notification SMS stays on the logging sender (Part 54's notification rule
still holds).

**Authlie owns the code.** Authlie generates the code, reads it out in the
call, and verifies it. It never returns the code to us. Part 54's "we still
own the codes" therefore no longer holds for Authlie requests:
- `otp_requests.provider_request_id` stores Authlie's request id, and
  `code_hash` is `NULL` (migration `20261108120000_otp_provider_request_id`).
- The dev `logging` provider still generates and argon2-hashes the code
  locally and stores `code_hash`, with `provider_request_id` `NULL`.
- We still own the request row: our `requestId` contract, our expiry check,
  our 5-attempt counter, purpose checks, the per-phone Redis limit (3 per
  10 min), and the `PASSWORD_RESET` verify-then-reset flow are unchanged.
  Authlie's own limits (5 attempts, 5-minute TTL) sit behind ours.

**Shape.**
- `OtpProviderPort` (`identity-auth/application/ports/otp-provider.port.ts`)
  replaces `OtpSenderPort`, with `start()` and `check()`. `check()` returns
  `MATCH`, `MISMATCH`, `EXPIRED`, `LOCKED`, or `INVALID`.
- `validateOtpCode` (`domain/otp-verification.util.ts`) maps those outcomes
  to the existing errors. `VerifyOtpUseCase` now uses it too, with no
  purpose check (same behaviour as its old inline copy).
- `RequestOtpUseCase` picks the row id first, calls the provider with it as
  Authlie's `client_reference`, and only then inserts the row, so a failed
  call leaves no orphan row.
- `AuthlieOtpProvider` sends `POST {base}/v1/otp/request` with
  `{phone_number, code_length: 6, locale: 'ar', client_reference}` and
  `POST {base}/v1/otp/verify` with `{id, code}`, using a Bearer key, plain
  `fetch`, and a 10 s timeout. It never logs the code or key.

**Response mapping.**

| Authlie | Ours |
|---|---|
| request 200/201 | row stored (200 = same number within 10 s, same call reused) |
| request 422 | 400 `INVALID_PHONE` |
| request/verify 429 | 429 `RATE_LIMITED` |
| verify 200 `verified: true` | `MATCH` |
| verify 200 `verified: false` | `MISMATCH` (counts an attempt), or `LOCKED` when `attempts_remaining` is 0 |
| verify 404 | 400 `INVALID_CODE` |
| verify 409 (`already_finalized`, includes a call cancelled by a newer request) / 410 | 410 `CODE_EXPIRED` |
| verify 423 | 423 `TOO_MANY_ATTEMPTS` |
| 401, 5xx, network/timeout | 502 `GATEWAY_UNAVAILABLE` |

**Known trade-off.** An Authlie `MATCH` is final on Authlie's side. If our
success transaction then fails (login, or marking a reset request
verified), a retry gets `CODE_EXPIRED` and the user requests a new call.

**Config.**
- `OTP_PROVIDER` (`''`/`logging`/`authlie`), `AUTHLIE_API_KEY`, and
  `AUTHLIE_BASE_URL` (default `https://app.authlie.com`).
  `SMS_PROVIDER`/`SMSMISR_*` are gone.
- `authlie` without a key fails at boot in every environment.
- Production refuses to boot unless `OTP_PROVIDER=authlie`.

**API contract.** No endpoint request or response shape changed. The
clients must word the OTP screen as a phone call, not an SMS.

**Operational prerequisites (outside code).**
- Keep the Authlie balance topped up. Every accepted request places a paid
  call, and the per-phone Redis limit is still the only pumping defence.
- Keys are `authlie_live_…`; no sandbox is documented.

**Not changed / not built.** Call-status polling (`GET /v1/otp/{id}`:
`calling`, `delivered`, `no_answer`, `failed`) isn't exposed to clients.


---

## PART 57 — Mobile Wallet Back on Paymob; Paymob Return Page (2026-12-07)

**Decision (user, 2026-12-07).** Online appointment payments go through
**Paymob** for both `CARD` and `MOBILE_WALLET`, so every transaction shows up
in the Paymob dashboard. This reverses Part 55's move of wallets to Fawry
MWALLET. `FAWRY` stays on the direct FawryPay integration and stays disabled
in the appointment DTO. Wallet top-up (`POST /v1/wallet/top-up`) is
unchanged (card only) until it's confirmed whether Paymob supports topping
up the in-app wallet through a mobile wallet.

**Shape.**
- `PaymentGatewayPort.initiateMobileWalletPayment` is restored. It requests
  a payment key on `PAYMOB_INTEGRATION_ID_WALLET`, then calls
  `POST /api/acceptance/payments/pay` with
  `{ source: { identifier: <01XXXXXXXXX>, subtype: 'WALLET' } }` and returns
  Paymob's `redirect_url`. This is the same flow that produced the
  September test-mode wallet transactions.
  - A `+201…` number is converted to local `01…` before it's sent.
  - Paymob picks Vodafone/Etisalat/Orange Cash from the number, so
    `walletProvider` stays deprecated and ignored.
- Paymob methods (`CARD`, `MOBILE_WALLET`) send the attempt UUID as
  `merchant_order_id`. Only `FAWRY` uses `fawry_merchant_ref_num`.
- Billing data is required for `CARD` and optional for `MOBILE_WALLET`. When
  it's omitted, the adapter sends Paymob placeholders.
- These pieces now include `MOBILE_WALLET`:
  - the webhook (`/v1/webhooks/payments/paymob`, HMAC-verified);
  - reconciliation (`findStalePendingOnline`);
  - the late-payment path, which credits the patient's wallet.
- The upstream cancel on hold expiry is now `FAWRY` only.
- `POST /v1/appointments/{holdId}/payments` additionally returns
  `appointmentId`. This is additive: it's the intent's `payable_id`, which
  the webhook creates the appointment under. The client polls
  `GET /v1/appointments/{appointmentId}`, which returns 404 until the
  payment is confirmed and then the `CONFIRMED` appointment.

**Return page.** `GET /v1/payments/paymob/return` (`PaymobReturnController`)
is the URL to set as each integration's **Transaction response callback**.
- It serves a static Arabic HTML page with `no-store` and a locked-down CSP.
- It never reads or echoes the query string, and never writes anything.
- It is not a confirmation. Only the HMAC-verified webhook (or
  reconciliation) confirms a payment.
- The app's WebView detects this URL, closes, and polls.
- It's written with `@Res()` so `ResponseInterceptor` doesn't wrap it in the
  JSON envelope.

**Config.**
- New: `PAYMOB_INTEGRATION_ID_WALLET`.
- On **both** Paymob integrations (card and wallet):
  - Transaction processed callback = `https://<api-host>/v1/webhooks/payments/paymob`
  - Transaction response callback = `https://<api-host>/v1/payments/paymob/return`

---

## PART 58 — Kashier as a Second Online Gateway (2026-12-23)

**Decision (user, 2026-12-23).** Add **Kashier**. It sits alongside Paymob for
`CARD` and `MOBILE_WALLET` instead of replacing it: `ONLINE_PAYMENT_PROVIDER`
picks the gateway for new payments and defaults to `paymob`, so nothing changes
until it's set to `kashier`. The user chose Kashier for new payments once the
checks at the end of this part pass; Paymob stays the default until then.
`FAWRY` is unaffected.

**Status.** Built from Kashier's published docs and covered by unit tests,
including their signature example. **Sandbox, 2026-12-24:** a 12.00 EGP test card
payment was made, read back by the order lookup as `PAID` with its transaction id and
amount, and refunded; repeating the refund sent nothing. The webhook, a declined card,
a mobile wallet and a booking from the app have not been run yet.

**Selection and routing.**
- `KashierPaymentGatewayAdapter` is a second `PaymentGatewayPort`, bound to
  `KASHIER_GATEWAY`. Both adapters are always bound. Callers go through
  `OnlinePaymentGateways`, never the tokens directly.
- Each attempt is stamped with its gateway (`PaymentAttempt.metadata.gateway`)
  before the gateway is called. Reconciliation asks that gateway, not the
  active one. An attempt with no stamp predates this part and is Paymob's.
- Both webhooks stay open whichever gateway is active, so a switch doesn't
  strand payments in progress. Keep both sets of credentials for at least a day
  after switching.

**Payment session.** One `POST /v3/payment/sessions` per attempt, with the
attempt UUID as `order`, `maxFailureAttempts: 1`, and `expireAt` set to the hold's
deadline. The patient pays on Kashier's hosted page.
- `sessionUrl` goes to the client untouched. Its fragment is the session's
  client secret, so it is never stored or logged.
- For `MOBILE_WALLET` the patient types the wallet number again on Kashier's
  page, because a session has no field for it.

**Webhook.** `POST /v1/webhooks/payments/kashier`, signed in the
`x-kashier-signature` header (HMAC-SHA256 with the Payment API Key).
- The payload lists its own signed keys, so we also require that list to cover
  every field we act on and to contain only plain key names. Otherwise the
  signed redirect query, which the payer can see, could be replayed as a webhook.
- `event` is the operation, not the outcome. Only `pay` with `SUCCESS` or
  `FAILURE` is acted on; refunds, voids and `PENDING` are acknowledged and ignored.
- The idempotency key is `kashier:<transactionId>:<status>` (`ParsedWebhookEvent.idempotencyKey`). The plain transaction id is what is saved on
  the attempt, shown to admins and refunded.
- Amounts are in major units and converted to cents before the usual check
  against the intent.

**Refunds (2026-12-24, with Part 59).** `ProcessPendingRefundsUseCase` sends each refund to the gateway stamped
on the paid attempt, whichever gateway is active. `PUT /v3/orders/{orderId}` on the `fep` host, Kashier's own order id.
- Kashier documents no idempotency key, so `refund()` reads the order first. An earlier successful refund or void
  counts as done and is never repeated; a partial one needs a person.
- `PENDING` is not success, because it can still end in `FAILURE`. The row stays open and the next run reads the order again.
- A completed refund answers `response.status: REFUNDED` (seen in the sandbox), not the documented `SUCCESS`. Both are accepted.
- Kashier pays refunds from the available balance, not the pending one, so early refunds can be refused until money settles.
- `GET /v1/finance/refunds` returns `gateway` (`paymob`, `kashier` or `fawry`), so Ops know which dashboard to use.

**Return page.** `GET /v1/payments/kashier/return` redirects to
`/v1/payments/paymob/return?success=true|false`. App builds already released
close their WebView only on that path, so they work without an update. It is not
a confirmation.

**Config.** `KASHIER_MODE`, `KASHIER_MERCHANT_ID`, `KASHIER_API_KEY`,
`KASHIER_SECRET_KEY`, `KASHIER_CALLBACK_BASE_URL`, on both the API and the worker.
With `kashier` selected, a missing value stops the boot, and production must also
set `KASHIER_MODE` explicitly.

**Before switching it on.**
1. Pay by card and by wallet in test mode, successfully and declined. Check that
   one decline really ends the session (`maxFailureAttempts: 1`).
2. Give the secret key "Payment sessions: Write" and "Transactions: Read" (the
   latter for the order lookup reconciliation uses), plus "Transactions: Write"
   for refunds.
3. Check that a webhook and the order lookup report the same transaction id.
4. Refund a wallet payment (card done 2026-12-24). Wallet refunds aren't documented separately.
5. IP allow-list: the dashboard says a key with no addresses accepts calls from
   anywhere, while the docs say to add at least one. An allow-list takes only exact
   public IPv4 addresses, so using one needs a fixed outbound IP, which Cloud Run
   doesn't have by default.

## 2026-10-03 current-source addendum — approved privacy and employee boundaries

This dated addendum supersedes historical open decisions or global-queue assumptions on these two boundaries. Canonical current evidence is `clinic-reservations/docs/V1_LAUNCH_READINESS.md`; earlier phase readiness scores and cloud counts remain dated history.

- **PM-SEC-01 / LR-024 approved:** pharmacy staff may read and review patient prescriptions only through pharmacy orders authorized for their own branch. Backend `315a02a` (externally committed) removes global staff prescription queue/read/review access and exposes `GET /v1/pharmacy-orders/:id/prescription` and `POST /v1/pharmacy-orders/:id/prescription/review`. The pharmacy application layer checks branch/order scope before the exported prescription service. No new global pharmacist role is approved. Live client and media signing remain release gates.
- **Managed employee identity approved:** doctor-managed clinic employees use a distinct account, never linked to a personal PATIENT or DOCTOR identity. Shared staff guards also preserve pharmacy/lab branch ownership. Every historical membership, including revoked rows, must remain the same staff role/context/owner; new staff and exact-owner revoked reactivation are allowed. An unrelated existing patient phone, empty unproven identity, personal membership grant or another owner's staff scope is rejected. Personal PATIENT + DOCTOR identities remain valid.
- **Legacy remediation gate:** backend `31c7a90` (externally committed) blocks mixed employee/personal or multi-owner identities at membership/credential mutations and token issuance/rotation. Revocation does not erase historical conflict. Any legacy separation plus password/session remediation needs an explicitly reviewed environment-specific operation; no live data rewrite occurred in this audit.
- **Suspension guarantee:** shared auth-row locking prevents post-suspension token issuance from committing after the suspension transaction returns; refresh tokens/devices are revoked. Already-issued access JWTs retain their configured TTL; immediate global JWT invalidation is not claimed.
- Shared multipart parsing now permits the largest supported request (four metadata fields + five files) while rejecting a tenth total part, excess/repeated fields, names over 100 and values over the retained 1 MiB limit. Existing 15 MiB document and route file caps remain. Twelve actual Express/Multer parser regressions pass; deployment memory/concurrency and live provider/device verification remain open.

## 2026-11-16 addendum — Doctor reviews un-postponed (appointment-anchored)

Product decision (user, 2026-11-16): patients rate doctors after a visit; ratings show in doctor search/detail, the doctor's own profile and the Admin console. Plan: `appback/plans/doctor_reviews_plan.md`.

- **Anchor is the appointment, not the encounter.** File 11 Part 03 says Reviews "cannot exist without a completed encounter" and lists `AppointmentCompleted` as the event that unlocks them. No code creates `encounters`/`health_records` (encounter-emr stays POSTPONE), so an `encounter_id` FK would make every review impossible. `reviews.encounter_id` is therefore replaced by `reviews.appointment_id` (unique): one review per appointment, allowed only when `appointments.status = COMPLETED` (visit `LEFT`). If encounter-emr is built later, add a nullable `encounter_id` alongside; do not re-key reviews.
- **Scope:** doctors only (`subject_type = DOCTOR`, `subject_id = doctors.id`); clinics/pharmacies/labs stay POSTPONE.
- **Moderation:** published immediately (`status = PUBLISHED`); Admin may hide (`HIDDEN`). Hidden reviews are excluded from public lists and aggregates. Patients cannot edit or delete.
- **Privacy:** public/doctor views show the patient's first name only; Admin sees the full name.
- **Aggregates:** `doctors.rating_avg`/`rating_count` are recomputed from PUBLISHED reviews in the same transaction as the review write or visibility change, under a `FOR UPDATE` lock on the doctor row, through provider-directory's exported `RecomputeDoctorRatingUseCase` (reviews never writes `doctors` directly). The write does not bump `doctors.version`, so it never conflicts with an Admin edit.
- **Migration** `20261116120000_doctor_reviews` assumes `reviews` is empty (no writer existed); it fails loudly otherwise. It also adds `CHECK (rating BETWEEN 1 AND 5)`.
- **Endpoints:** `POST /v1/reviews`, `GET /v1/reviews/by-appointment/{id}`, `GET /v1/doctors/{id}/reviews` (public), `GET /v1/doctors/me/reviews`, Admin `GET /v1/reviews` and `PATCH /v1/reviews/{id}/visibility`. Notification: outbox `DoctorReviewed` → INFORMATIONAL push to the doctor.

## Part 59 — 2026-12-23 addendum — Service-fee refunds to the original method; patient wallet retired

Product decision (user, 2026-12-23): the app has no patient wallet. The patient's page shows only service-fee payments and refunds. This replaces the "never refunded" rule of 2026-11-22 and Part 57's "late payment credits the wallet".

**Refund rule.**

| Case | Refund |
|---|---|
| Paid, but the hold had expired so no appointment exists | Whole service fee |
| The doctor side cancels a confirmed appointment | Whole service fee |
| The patient cancels | None |

The canceller's authorization scope decides, not the `reason` sent in the request.

**Destination.** The card or e-wallet that paid, through the gateway's refund API. No new code credits `wallets`. Appointments already paid with `INTERNAL_WALLET` are the exception: they return to that balance, which is where the money came from.

**Mechanics.**
- The refund request is written in the same transaction as the cancellation or the webhook. The gateway call happens later in the worker, so a slow or failing gateway never blocks either one.
- `refunds` has `attempts`, `next_attempt_at`, `last_error`, `gateway_refund_reference` and `completed_at`. `payment_attempts.gateway_transaction_id` stores the paid transaction. Migration `20261223120000_service_fee_gateway_refunds` is additive.
- At most one refund per intent: the intent row is locked, and an open refund is reused.
- Refunds written as `PROCESSING` before this change have `attempts = 0` and are left alone. They are not sent to the gateway.
- A late success on an intent the sweep had already `CANCELLED` is now refunded. It was silently ignored before.

**Wallet.** Endpoints and tables stay so that installed builds keep working and owed money can be paid out. A withdrawal of the whole balance is accepted below the minimum, because patients can no longer top up and account deletion requires a zero balance.

**Admin visibility (2026-12-23, later the same day).** A new withdrawal request notifies every admin (`NewWithdrawalRequestForAdmin`, no payout account in the event). `GET /v1/finance/refunds` (ADMIN) lists the refunds a gateway keeps refusing. No refund is ever `FAILED`, because retries do not stop, so the list selects `attempts > 0` on open rows; `PROCESSING` rows with `attempts = 0` stay out. There is no retry or mark-as-refunded action: Ops refunds on the Paymob dashboard and the next run completes the row. The Fawry adapter does not check for an earlier refund; that must be added before `FAWRY` is enabled.

**Before go-live.** Run one card refund and one mobile-wallet refund in Paymob test mode and check the response fields the adapter reads. Neither was possible from the development machine.

## Part 60 — 2026-12-25 addendum — Pre-launch audit of booking and online payment

Fixes found while reviewing the live release (`e1ee4b7`). No migration. Every API change is additive, so installed builds keep working. Deploy the worker, then the API, then an app build that uses it: an older worker would mark the new event names `SKIPPED`.

**Hold payment status.** `GET /v1/appointments/{holdId}/payments` answers `PENDING`, `FAILED` (declined, the hold can be paid again), `EXPIRED`, `CONFIRMED`, `REFUND_PENDING` or `REFUNDED`, for the hold's own patient. `POST …/payments/check` returns the same after asking the gateway about an attempt with no outcome. Before this the app could only poll the appointment and read every other result as 404. The gateway's return page is never proof of payment.

**Money that was taken always ends as a booking or a refund.**
- Reconciliation also checks appointment intents that are no longer `CREATED`. A card hold lasts 5 minutes, so the sweep had usually cancelled the intent before the first check, and a payment whose webhook was lost was never found. These are checked on every run for 2 hours, then hourly for 48 hours. All unresolved attempts are checked, not only the latest.
- A retry first asks the gateway about the earlier session. If it was paid, the retry is refused with 409 `PAYMENT_ALREADY_RECEIVED` and the first payment is processed.
- If two sessions are paid anyway, the second is logged as an error and audited (`payments.payment_attempt.duplicate_payment_detected`). It is **not** refunded automatically: `refunds` allows one refund per intent. Open owner decision.
- A failure that arrives late never overwrites a successful attempt.
- Switching method on a retry updates the intent's `method`.

**Who is told.** A booking confirmed by webhook, which is every booking from the app, now notifies the doctor and the branch's assistants. It did not before. When the clinic moves an appointment the patient is told (`AppointmentRescheduledForPatient`), and the doctor is told if an assistant moved it (`AppointmentRescheduledByStaffForDoctor`). Use a new event name when adding a notification to an existing event: registering a handler re-queues old `SKIPPED` rows with that name.

**Refund on the appointment.** `payment.refundStatus` (`PENDING` or `COMPLETED`) and `payment.refundAmount` are present on the patient's appointment once a refund was requested.

**Rate limit.** `trust proxy` is `TRUST_PROXY_HOPS = 1`, for Cloud Run without a load balancer. Before this `req.ip` was the proxy's address, so callers shared one limit. Raise it by one for each proxy added in front (a load balancer, a CDN). A value that is too high lets a client choose its own address.

**Return page.** Two fixed Arabic pages under the صحتين بلس brand. Only an explicit `false` selects "payment not completed".

**Evidence.** `test/online-payment.e2e-spec.ts` runs these flows over HTTP on a real Postgres with a stand-in gateway. Nothing in this part was run against Kashier.

**Open.** Refund of a duplicate payment. Clinic staff can still book into or move to a slot that has already ended. Assistants are not told when the doctor cancels.

## Part 61 — 2026-12-27 addendum — Patient residence, and booking for someone else

Owner decisions (2026-12-27): details of another person are written with each booking, with no saved family profiles (`family-accounts` stays postponed); they are name, phone and residence only; residence is governorate, city or markaz, and an optional village or area, shown to the doctor as typed; residence is mandatory when booking.

**Residence.** `users.residence_governorate/city/area`, set through `PATCH /v1/auth/me` `residence` (replaces the whole value) and returned by `GET /v1/auth/me`. The governorate is a code from the app's list; city and area are free text with whitespace collapsed. The API does **not** require it for an own booking, because app builds up to 37 do not send it. The app asks for it before the hold.

**Booking for someone else.** Optional `bookedFor` on `POST /v1/appointments/hold`. It is stored on the hold and copied to the appointment at confirmation (direct, or by payment webhook) and at every reschedule. `patient_id` stays the account holder, who pays, manages the visit and gets the notifications. `booked_for_name IS NULL` means the account holder is the patient.

**What the doctor sees.** `patientResidence` for an own visit; `bookedFor {fullName, phone, residence}` otherwise. `patientName` and `patientPhone` stay the account holder's.

**Medical history stays closed.** A `bookedFor` visit gives the doctor no relationship with the account holder's record. A clinical request for that account must then name its `appointmentId`, or it is refused with 422 `BOOKED_FOR_APPOINTMENT_REQUIRED`.

**Prescriptions and lab orders** go to the account holder. The patient's name is resolved from the appointment (the prescription's first, then the order's) through `GetOrderPatientNamesUseCase`. Pharmacy and laboratory orders carry `bookedForName`, and `patient.firstName` already holds that name, so the staff consoles need no change. The masked phone stays the account holder's.

**Account deletion** clears the residence and replaces the names of people the account booked for. The name is not set to NULL, which would turn those visits into the account holder's own.

**Release order.** Migration `20261227120000_patient_residence_and_booked_for` (additive), worker, API, then the app: unknown request fields are rejected, so a new app build cannot save a residence or book for someone else on an old API. A doctor on an old app build sees the account holder's name on a visit booked for someone else.

**Evidence.** Unit suites. Two cases were added to `test/online-payment.e2e-spec.ts`; they and the migration were **not** run on a real Postgres on the development machine.

**Open.** The privacy policy and the Play data-safety form must list residence and another person's name, phone and residence. Consent of the other person is not recorded.

## Part 62 — 2026-12-27 addendum — The patient's visit number

Owner decisions (2026-12-27): the number follows the **appointment time** (the first time of the clinic's day is 1), not who booked first; other patients' numbers never change after a cancellation or a move, so gaps are normal; the patient sees only their own number, with no "now serving" display.

**The number belongs to the slot**, `appointment_slots.visit_number`, not to the appointment. `GenerateSlotsUseCase` sets it once, when it creates a doctor's day at a branch: position by start time over every shift of that branch-local day. A day is generated in one go and never again, so the number is final. Two patients cannot get the same number, because a slot has one occupying appointment (`appointments_occupying_slot_id_key`). No counter and no lock are needed.

**API.** `visitNumber` (integer or `null`) on the patient's appointment (`GET /v1/appointments`, `/{id}`), on the doctor's and assistant's appointment views, and in the reschedule result. It is `null` for a `CANCELLED` or `RESCHEDULED` appointment, whose slot another patient may hold, and for a slot generated before this part. A moved appointment has the number of its new time. The confirmation notification, and the one sent when the clinic moves the visit, include the number.

**Migrations.** `20261227180000_slot_visit_number` adds the column. `20261227180100_backfill_slot_visit_number` numbers existing slots from the branch's current day on; it is a separate file so the table lock of the first is not held during the update. Older visits stay without a number.

**Release order.** Migrations, worker, API, then the app. A day that an old worker generates between the migration and the new worker has no numbers: run the backfill file's `UPDATE` once more after the new worker is live. It is safe to repeat. The app hides the number when it is `null` or absent. The development seed `seed-doctor-mahmoud.ts` writes its slots directly, without numbers; the same `UPDATE` numbers them.

**Evidence.** Unit suites. Assertions were added to `test/scheduling-availability.e2e-spec.ts` and `test/online-payment.e2e-spec.ts` but **not** run (Docker was off). The two migrations, and that of Part 61, ran on PGlite (Postgres 17) against reduced copies of the tables: numbering per branch-local day, an unknown time zone, past days left alone, and a repeated backfill. They were not run through `prisma migrate deploy` on the full schema.
