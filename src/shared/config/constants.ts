/**
 * Central registry of engineering constants — File 12 Part 08.
 *
 * Anything an Admin can tune at runtime (cancellation fee tiers, commission
 * rate, notification quiet hours) belongs in `policy_configs`, not here
 * (File 11 Part 12: "never hardcoded — computed server-side from policy
 * config"). This file is only for values File 11/12 fix as engineering
 * defaults. Every constant cites its source — don't add a bare number.
 */

/** File 11 Part 07.1 / `DEC-B08` recommended default. */
export const AUTH_CONSTANTS = {
  ACCESS_TOKEN_TTL_SECONDS: 30 * 60,
  REFRESH_TOKEN_TTL_SECONDS: 30 * 24 * 60 * 60,
} as const;

/** File 11 Part 12 (hold TTL matches the Flutter Architecture doc §4); grace period is `DEC-B11`'s recommended default. */
export const APPOINTMENT_CONSTANTS = {
  HOLD_TTL_MINUTES: 5,
  NO_SHOW_GRACE_PERIOD_MINUTES: 15,
} as const;

/**
 * File 12 Part 51: a wallet top-up has no `AppointmentHold`/slot to borrow a
 * deadline from, unlike the appointment-payment methods — this is an
 * engineering default (no slot-contention risk, so less time-critical than
 * Fawry's 15-minute window), not a File 10/11 citation.
 */
export const PAYMENT_CONSTANTS = {
  WALLET_TOPUP_WINDOW_MINUTES: 15,
  /** Online (CARD) intents still CREATED after this long are reconciled against Paymob. */
  RECONCILE_AFTER_MINUTES: 5,
  /** Reconciliation ignores intents older than this (hours). */
  RECONCILE_MAX_AGE_HOURS: 48,
  /** Closed (cancelled/captured) appointment payments younger than this (hours) are checked on every run; older ones once an hour. */
  RECONCILE_CLOSED_RECENT_HOURS: 2,
  /** A PENDING wallet top-up older than this is abandoned: reconciled once more, then expired. */
  STALE_TOPUP_HOURS: 24,
  /** Wallet top-up limits (EGP). Minimum is the current SERVICE_FEE policy, not a constant. */
  TOPUP_MAX_PER_OPERATION: 5000,
  TOPUP_MAX_DAILY: 10000,
  /** Minimum withdrawal = service fee x this multiplier (plan: x1, change here). */
  WITHDRAWAL_MIN_FEE_MULTIPLIER: 1,
} as const;

/** File 12 Part 59: sending refunds back to the card / e-wallet that paid. */
export const REFUND_CONSTANTS = {
  BATCH_SIZE: 20,
  /** A refund claimed this long ago without a result is tried again (the gateway is asked first whether it already went through). */
  STALE_PROCESSING_MINUTES: 10,
  /** Delay after the first failure; doubles each time up to the maximum. Retries never stop. */
  RETRY_BASE_MINUTES: 5,
  RETRY_MAX_MINUTES: 24 * 60,
  /** From this attempt on, a failure is logged as an error for Ops. */
  ALERT_AFTER_ATTEMPTS: 5,
} as const;

/**
 * File 11 Part 20 requires retry-with-backoff before an outbox event is
 * parked FAILED, but doesn't specify the count/interval — these are
 * engineering starting points in the same spirit as `DEC-B09`
 * ("start conservative, tune from real traffic"), not a File 10/11 citation.
 */
export const OUTBOX_CONSTANTS = {
  MAX_ATTEMPTS: 5,
  POLL_INTERVAL_MS: 2000,
  BATCH_SIZE: 20,
  /**
   * A PROCESSING row untouched this long belongs to a worker that died
   * mid-handler; it is claimable again. Handlers must stay idempotent
   * (notifications dedupe on `source_event_id`), since a slow-but-alive
   * worker can overlap with the reclaim (2026-09-26).
   */
  STALE_PROCESSING_MINUTES: 10,
} as const;

/**
 * File 11 Part 19: "retried by a worker on FAILED up to N attempts, then
 * marked permanently FAILED" doesn't state N — same "engineering starting
 * point, tune from real traffic" spirit as `OUTBOX_CONSTANTS`, not a File
 * 10/11 citation. This is a SEPARATE retry loop from `OUTBOX_CONSTANTS`
 * (that one retries *delivering the event to the handler*; this one retries
 * *actually sending* an individual channel row the handler already created
 * — File 12 Part 53).
 */
export const NOTIFICATION_CONSTANTS = {
  MAX_SEND_ATTEMPTS: 5,
  RETRY_SWEEP_BATCH_SIZE: 50,
  DEFAULT_LIST_LIMIT: 20,
  /** Delivery claim lease; an expired lease (crashed worker) makes the row retryable again (2026-09-26). */
  DELIVERY_LEASE_MS: 10 * 60_000,
} as const;

/** File 11 Part 12 ("e.g., next 30 days") / File 12 Part 33.9. */
export const SCHEDULING_CONSTANTS = {
  SLOT_GENERATION_WINDOW_DAYS: 30,
} as const;

/**
 * ADR-005 (`docs/decisions/ADR-005-PROVIDER-SELF-REGISTRATION.md`, FILE_12
 * Part 34) — the self-registration form doesn't collect a branch timezone,
 * affiliation currency, or address country; these are flagged engineering
 * defaults for the Egypt-first MVP launch, not silently inline-guessed.
 */
export const PROVIDER_REGISTRATION_CONSTANTS = {
  DEFAULT_IANA_TIMEZONE: 'Africa/Cairo',
  DEFAULT_CURRENCY: 'EGP',
  DEFAULT_COUNTRY_CODE: 'EG',
} as const;

/** File 11 Part 01: single-region MVP launch — every `policy_configs` read defaults to this region until multi-region is built. */
export const REGION_CONSTANTS = {
  DEFAULT_REGION_CODE: 'EG',
} as const;

/**
 * File 12 Part 39.2: order creation broadcasts to the nearest N verified
 * pharmacy branches within this radius, reusing `SearchPharmacyBranchesUseCase`
 * (Part 38) rather than a new query. Radius matches that endpoint's own
 * default (Part 38 item 3) for consistency between search and broadcast.
 */
export const PHARMACY_CONSTANTS = {
  BROADCAST_FANOUT_COUNT: 5,
  BROADCAST_RADIUS_KM: 15,
} as const;

/**
 * File 12 Part 60: proxies in front of the API that append to `X-Forwarded-For`.
 * Cloud Run is one: it appends the real client address last, after anything the
 * client sent itself. Without this `req.ip` is Cloud Run's own address, so every
 * user shares one rate limit. Putting a load balancer in
 * front of Cloud Run adds a hop: raise it then.
 */
export const TRUST_PROXY_HOPS = 1;

/**
 * `DEC-B09` — explicitly delegated to engineering discretion. This is the
 * global fallback only; endpoints with a documented stricter need (e.g.
 * `/otp/request`, File 11 Part 05.1) override it per-route with `@Throttle()`
 * when that endpoint is built — not raised here speculatively.
 */
export const RATE_LIMIT_DEFAULT = {
  TTL_SECONDS: 60,
  LIMIT: 100,
} as const;

/**
 * User-generated media/document uploads (`DEC-009`, resolved via ImageKit —
 * File 11 Part 04: "MIME allowlist (jpeg/png/pdf), size/count validated at
 * the API layer before touching storage"). File 11/12 give the MIME
 * allowlist but no exact byte sizes — those are engineering defaults for the
 * launch pilot, same spirit as `RATE_LIMIT_DEFAULT`, not a source-doc
 * citation. `PRESCRIPTION_MAX_FILES` is the one number File 10 §2.3 does
 * state explicitly, preserved unchanged from the pre-ImageKit implementation.
 */
export const MEDIA_CONSTANTS = {
  IMAGE_MIME_TYPES: ['image/jpeg', 'image/png'] as string[],
  DOCUMENT_MIME_TYPES: ['image/jpeg', 'image/png', 'application/pdf'] as string[],
  MAX_IMAGE_SIZE_BYTES: 8 * 1024 * 1024,
  MAX_DOCUMENT_SIZE_BYTES: 15 * 1024 * 1024,
  PRESCRIPTION_MAX_FILES: 5,
  LAB_RESULT_MAX_FILES: 5,
  /** Largest upload DTO: provider patientId/documentType/appointmentId/notes. */
  MULTIPART_MAX_FIELDS: 4,
  /** Preserve Busboy's existing default per-field value cap. */
  MULTIPART_MAX_FIELD_SIZE_BYTES: 1024 * 1024,
  /** Explicitly enables Multer's multipart field-name length backstop. */
  MULTIPART_MAX_FIELD_NAME_SIZE: 100,
  /** How long a freshly generated signed URL for a private file stays valid (read-time only — never persisted). */
  SIGNED_URL_TTL_SECONDS: 5 * 60,
} as const;
