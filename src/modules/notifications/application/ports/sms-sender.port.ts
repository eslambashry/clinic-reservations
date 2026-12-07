export const SMS_SENDER = Symbol('SMS_SENDER');

/** Notification SMS has no provider: `DEC-003` (File 12 Part 56) chose Authlie voice-call OTP for login/reset codes only, not notifications. */
export interface SmsSenderPort {
  send(phone: string, message: string): Promise<void>;
}

/**
 * The SMS channel cannot deliver at all (no provider configured). Distinct
 * from a transient send failure: retrying cannot succeed, so the delivery
 * row is closed as FAILED immediately instead of burning every retry.
 */
export class SmsChannelUnavailableError extends Error {
  constructor() {
    super('SMS_PROVIDER_NOT_CONFIGURED');
    this.name = 'SmsChannelUnavailableError';
  }
}
