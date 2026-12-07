import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { OtpRequestRepository } from '../infrastructure/otp-request.repository';
import { PhoneRateLimiterService } from '../infrastructure/phone-rate-limiter.service';
import { OTP_PROVIDER, OtpPurpose, OtpProviderPort } from './ports/otp-provider.port';

export interface RequestOtpInput {
  phone: string;
  /** For the File 10 §2.3 security log (request attempt: phone, ip, timestamp) — not stored in `otp_requests`. */
  ip?: string;
  /** Defaults to the unified login/signup purpose — pass 'PASSWORD_RESET' for `ForgotPasswordUseCase`. */
  purpose?: OtpPurpose;
}

export interface RequestOtpResult {
  requestId: string;
  expiresInSeconds: number;
}

/** No separate signup flow — OTP is unified login/signup (File 11 07.1). */
const OTP_PURPOSE: OtpPurpose = 'LOGIN_OR_SIGNUP';

@Injectable()
export class RequestOtpUseCase {
  private readonly logger = new Logger(RequestOtpUseCase.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OtpRequestRepository) private readonly otpRequests: OtpRequestRepository,
    @Inject(PhoneRateLimiterService) private readonly rateLimiter: PhoneRateLimiterService,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProviderPort,
  ) {}

  async execute(input: RequestOtpInput): Promise<RequestOtpResult> {
    const allowed = await this.rateLimiter.consume(input.phone);
    if (!allowed) {
      throw new DomainError(
        429,
        'RATE_LIMITED',
        'طلبات كثيرة لرمز التحقق على هذا الرقم. انتظر قليلاً ثم أعد المحاولة.',
      );
    }

    // The provider is called before the row exists, so a failed call leaves
    // no orphan request. The id is chosen here so the provider can carry it
    // as its own reference (File 12 Part 56).
    const requestId = randomUUID();
    const purpose = input.purpose ?? OTP_PURPOSE;
    const started = await this.otpProvider.start({ requestId, phone: input.phone, purpose });

    // No multi-write atomicity concern here (one row) — no transaction needed.
    const otpRequest = await this.otpRequests.create(this.prisma, {
      id: requestId,
      phone: input.phone,
      codeHash: started.codeHash,
      providerRequestId: started.providerRequestId,
      purpose,
      expiresAt: started.expiresAt,
    });

    // Security log (File 10 §2.3) — deliberately not a PHI/audit_logs row.
    this.logger.log(`OTP requested for ${input.phone} from ${input.ip ?? 'unknown-ip'}`);

    return {
      requestId: otpRequest.id,
      expiresInSeconds: Math.max(0, Math.round((started.expiresAt.getTime() - Date.now()) / 1000)),
    };
  }
}
