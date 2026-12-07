import { DomainError } from '../../../shared/core/errors/domain-errors';
import { OTP_CONSTANTS } from './otp.constants';

/**
 * The subset of an `OtpRequest` row this check needs — kept as a narrow
 * structural type (not `@prisma/client`'s `OtpRequest`) so this stays
 * framework-free, per this module's `api/ → application/ → domain/ →
 * infrastructure/` layering (File 12 Part 05): domain code doesn't import
 * generated Prisma types or repositories.
 */
export interface OtpValidationRecord {
  id: string;
  code_hash: string | null;
  provider_request_id: string | null;
  purpose: string;
  attempts: number;
  consumed_at: Date | null;
  expires_at: Date;
}

export interface OtpValidationInput {
  code: string;
  /** When set, a request made for another purpose is rejected like an unknown one. */
  purpose?: string;
}

/** Mirrors `OtpCheckOutcome` (`application/ports/otp-provider.port.ts`) without importing the application layer. */
export type OtpCodeCheckOutcome = 'MATCH' | 'MISMATCH' | 'EXPIRED' | 'LOCKED' | 'INVALID';

export interface OtpValidationDeps {
  /** Asks the bound OTP provider whether `code` is right for this request (File 12 Part 56). */
  checkCode: (record: OtpValidationRecord, code: string) => Promise<OtpCodeCheckOutcome>;
  incrementAttempts: (id: string) => Promise<{ attempts: number }>;
}

/**
 * The shared "does this OTP code check out" rule set — `VerifyOtpUseCase`,
 * `VerifyResetCodeUseCase` call this instead of duplicating it.
 *
 * Throws `DomainError`:
 * - not found / already consumed / wrong purpose → 400 `INVALID_CODE`
 *   (never reveals which — a caller can't distinguish "no such request" from
 *   "already used" from "wrong purpose"); same for a request the provider
 *   doesn't know
 * - expired (by our clock, or the provider no longer accepts it) → 410
 *   `CODE_EXPIRED`
 * - attempts already at the max, or the provider locked the request → 423
 *   `TOO_MANY_ATTEMPTS`
 * - wrong code → persists an incremented attempt count via
 *   `incrementAttempts` and then 400 `INVALID_CODE`, or 423
 *   `TOO_MANY_ATTEMPTS` if that increment reaches the max — the increment
 *   must survive even though this call also throws, so it's deliberately
 *   awaited and persisted before the throw, not wrapped in whatever
 *   transaction the caller's success path uses.
 *
 * Our own expiry and attempt checks run before the provider is asked, so a
 * request that's already dead locally never reaches it.
 *
 * Resolves (no throw) once the code matches — callers decide what "valid"
 * means for them (consume + issue tokens, or mark verified for a reset).
 */
export async function validateOtpCode(
  otpRequest: OtpValidationRecord | null,
  input: OtpValidationInput,
  deps: OtpValidationDeps,
): Promise<void> {
  if (!otpRequest || otpRequest.consumed_at || (input.purpose !== undefined && otpRequest.purpose !== input.purpose)) {
    throw invalidCode();
  }

  if (otpRequest.expires_at.getTime() < Date.now()) {
    throw codeExpired();
  }

  if (otpRequest.attempts >= OTP_CONSTANTS.MAX_VERIFY_ATTEMPTS) {
    throw tooManyAttempts();
  }

  const outcome = await deps.checkCode(otpRequest, input.code);
  switch (outcome) {
    case 'MATCH':
      return;
    case 'EXPIRED':
      throw codeExpired();
    case 'LOCKED':
      throw tooManyAttempts();
    case 'INVALID':
      throw invalidCode();
    case 'MISMATCH': {
      const updated = await deps.incrementAttempts(otpRequest.id);
      if (updated.attempts >= OTP_CONSTANTS.MAX_VERIFY_ATTEMPTS) {
        throw tooManyAttempts();
      }
      throw invalidCode();
    }
  }
}

function invalidCode(): DomainError {
  return new DomainError(400, 'INVALID_CODE', 'رمز التحقق غير صحيح. راجع الرمز وأعد المحاولة.');
}

function codeExpired(): DomainError {
  return new DomainError(410, 'CODE_EXPIRED', 'انتهت صلاحية رمز التحقق. اطلب رمزًا جديدًا.');
}

function tooManyAttempts(): DomainError {
  return new DomainError(423, 'TOO_MANY_ATTEMPTS', 'تجاوزت عدد المحاولات المسموح بها. اطلب رمزًا جديدًا.');
}
