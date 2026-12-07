import { Injectable, Logger } from '@nestjs/common';
import { OtpCheckOutcome, OtpCheckRecord, OtpProviderPort, StartOtpInput, StartedOtp } from '../application/ports/otp-provider.port';
import { generateOtpCode, hashOtpCode, verifyOtpCode } from '../domain/otp-code.util';
import { OTP_CONSTANTS } from '../domain/otp.constants';

/**
 * Dev-only `OtpProviderPort`, bound when `OTP_PROVIDER` is unset/`logging`:
 * generates and argon2-hashes the code itself and logs it instead of
 * delivering it, so the OTP flow stays testable locally without Authlie
 * credentials or call charges. Production boot refuses to start without
 * `OTP_PROVIDER=authlie` (`env.validation.ts`), so this can never silently
 * swallow real users' codes.
 */
@Injectable()
export class LoggingOtpProvider implements OtpProviderPort {
  private readonly logger = new Logger(LoggingOtpProvider.name);

  async start(input: StartOtpInput): Promise<StartedOtp> {
    const code = generateOtpCode();
    const codeHash = await hashOtpCode(code);
    this.logger.warn(`[DEV-ONLY OTP DELIVERY] OTP_PROVIDER is not authlie — ${input.purpose} code for ${input.phone} is ${code}`);
    return {
      codeHash,
      providerRequestId: null,
      expiresAt: new Date(Date.now() + OTP_CONSTANTS.EXPIRES_IN_SECONDS * 1000),
    };
  }

  async check(record: OtpCheckRecord, code: string): Promise<OtpCheckOutcome> {
    // A row started by Authlie has no local hash to compare against.
    if (!record.code_hash) {
      return 'INVALID';
    }
    return (await verifyOtpCode(record.code_hash, code)) ? 'MATCH' : 'MISMATCH';
  }
}
