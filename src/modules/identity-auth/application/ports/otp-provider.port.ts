export const OTP_PROVIDER = Symbol('OTP_PROVIDER');

/** `otp_requests.purpose` values. */
export type OtpPurpose = 'LOGIN_OR_SIGNUP' | 'PASSWORD_RESET';

export interface StartOtpInput {
  /** Our `otp_requests.id`, chosen before the row exists so the provider can carry it as a reference. */
  requestId: string;
  phone: string;
  purpose: OtpPurpose;
}

/**
 * What `otp_requests` stores for a started OTP. Exactly one of `codeHash`
 * (we generated the code) and `providerRequestId` (the provider generated
 * it and keeps it) is set.
 */
export interface StartedOtp {
  codeHash: string | null;
  providerRequestId: string | null;
  expiresAt: Date;
}

/** The fields of an `otp_requests` row a provider needs to check a code. */
export interface OtpCheckRecord {
  code_hash: string | null;
  provider_request_id: string | null;
}

/**
 * - `MATCH`: the code is correct.
 * - `MISMATCH`: wrong code; it counts as a failed attempt.
 * - `EXPIRED`: the provider no longer accepts this request (expired, or
 *   replaced by a newer request); the user needs a new code.
 * - `LOCKED`: the provider locked the request after too many wrong codes.
 * - `INVALID`: this provider doesn't know the request.
 */
export type OtpCheckOutcome = 'MATCH' | 'MISMATCH' | 'EXPIRED' | 'LOCKED' | 'INVALID';

/**
 * File 12 Part 56: delivers an OTP and checks the code the user typed.
 * Bound to `AuthlieOtpProvider` when `OTP_PROVIDER=authlie` (voice call;
 * Authlie generates and verifies the code itself), otherwise to the dev-only
 * `LoggingOtpProvider` (`identity-auth.module.ts`). The use-cases keep owning
 * the request row, expiry, attempt limit, and purpose rules either way.
 */
export interface OtpProviderPort {
  start(input: StartOtpInput): Promise<StartedOtp>;
  check(record: OtpCheckRecord, code: string): Promise<OtpCheckOutcome>;
}
