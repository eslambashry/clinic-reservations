import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../shared/config/configuration';
import { DomainError, ExternalProviderError } from '../../../shared/core/errors/domain-errors';
import { OtpCheckOutcome, OtpCheckRecord, OtpProviderPort, StartOtpInput, StartedOtp } from '../application/ports/otp-provider.port';
import { OTP_CONSTANTS } from '../domain/otp.constants';

const REQUEST_TIMEOUT_MS = 10_000;
const LOCALE = 'ar';

interface AuthlieOtpRequest {
  id?: string;
  status?: string;
  expires_at?: string;
}

interface AuthlieVerifyResponse {
  verified?: boolean;
  attempts_remaining?: number | null;
}

interface AuthlieErrorBody {
  error?: { code?: string; message?: string };
}

interface AuthlieResponse<T> {
  status: number;
  body: T & AuthlieErrorBody;
}

/**
 * File 12 Part 56: production `OtpProviderPort`. Authlie places a voice call
 * that reads out a code it generates itself; the code is never returned to
 * us, so verification is delegated to Authlie too (`POST /v1/otp/verify`).
 * `otp_requests` keeps Authlie's request id in `provider_request_id` and no
 * `code_hash`. Plain `fetch`, no SDK (same as the payment adapters). Never
 * logs the code or the API key.
 */
@Injectable()
export class AuthlieOtpProvider implements OtpProviderPort {
  private readonly logger = new Logger(AuthlieOtpProvider.name);
  private readonly config: AppConfig['otp']['authlie'];

  constructor(@Inject(ConfigService) configService: ConfigService) {
    this.config = configService.get<AppConfig['otp']>('otp')?.authlie as AppConfig['otp']['authlie'];
  }

  async start(input: StartOtpInput): Promise<StartedOtp> {
    const { status, body } = await this.post<AuthlieOtpRequest>('/v1/otp/request', {
      phone_number: input.phone,
      code_length: OTP_CONSTANTS.CODE_LENGTH,
      locale: LOCALE,
      client_reference: input.requestId,
    });

    // 201 = new call placed; 200 = the same number asked again within 10 s,
    // so Authlie returns the call already in progress instead of a new one.
    if ((status === 200 || status === 201) && body.id) {
      this.logger.log(`OTP call ${status === 201 ? 'placed' : 'already in progress'} to ${maskPhone(input.phone)} (Authlie ${body.id})`);
      return { codeHash: null, providerRequestId: body.id, expiresAt: parseExpiry(body.expires_at) };
    }
    if (status === 422) {
      throw new DomainError(400, 'INVALID_PHONE', 'رقم الموبايل غير صحيح. أدخل رقم موبايل مصري صحيح.');
    }
    if (status === 429) {
      throw rateLimited();
    }
    throw this.providerFailure('request', status, body, input.phone);
  }

  async check(record: OtpCheckRecord, code: string): Promise<OtpCheckOutcome> {
    // A row started by the dev logging provider is unknown to Authlie.
    if (!record.provider_request_id) {
      return 'INVALID';
    }

    const { status, body } = await this.post<AuthlieVerifyResponse>('/v1/otp/verify', {
      id: record.provider_request_id,
      code,
    });

    if (status === 200) {
      if (body.verified === true) {
        return 'MATCH';
      }
      return body.attempts_remaining === 0 ? 'LOCKED' : 'MISMATCH';
    }
    switch (status) {
      case 404:
        return 'INVALID';
      // 409 `already_finalized` also covers a request Authlie cancelled
      // because a newer one was made for the same number — either way the
      // user needs a new code, same as an expired one.
      case 409:
      case 410:
        return 'EXPIRED';
      case 423:
        return 'LOCKED';
      case 429:
        throw rateLimited();
      default:
        throw this.providerFailure('verify', status, body);
    }
  }

  private async post<T>(path: string, payload: Record<string, unknown>): Promise<AuthlieResponse<T>> {
    try {
      const response = await fetch(`${this.config.baseUrl}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.apiKey ?? ''}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as T & AuthlieErrorBody;
      return { status: response.status, body };
    } catch (error) {
      // Network failure or timeout: no HTTP status to map.
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error({ reason, path }, 'Authlie request failed');
      throw new ExternalProviderError('Authlie', 502, error);
    }
  }

  private providerFailure(action: 'request' | 'verify', status: number, body: AuthlieErrorBody, phone?: string): ExternalProviderError {
    this.logger.error(
      { action, status, code: body.error?.code, reason: body.error?.message, to: phone ? maskPhone(phone) : undefined },
      'Authlie OTP call failed',
    );
    return new ExternalProviderError('Authlie', 502);
  }
}

function rateLimited(): DomainError {
  return new DomainError(429, 'RATE_LIMITED', 'طلبات كثيرة لرمز التحقق على هذا الرقم. انتظر قليلاً ثم أعد المحاولة.');
}

/** Falls back to our own TTL if Authlie's timestamp is missing or unparseable. */
function parseExpiry(expiresAt: string | undefined): Date {
  const parsed = expiresAt ? new Date(expiresAt) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date(Date.now() + OTP_CONSTANTS.EXPIRES_IN_SECONDS * 1000);
}

function maskPhone(phone: string): string {
  return phone.length > 4 ? `${phone.slice(0, 4)}****${phone.slice(-3)}` : '****';
}
