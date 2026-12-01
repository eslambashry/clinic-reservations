import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../shared/config/configuration';
import { DomainError, ExternalProviderError } from '../../../shared/core/errors/domain-errors';
import { OtpSenderPort } from '../application/ports/otp-sender.port';

const OTP_URL = 'https://v3.api.beon.chat/api/v4/messages/otp';
const TIMEOUT_MS = 10_000;

/**
 * BeOn delivers the supplied code via SMS, using the account's OTP template.
 * Nest still generates, expires and verifies codes. No automatic retries:
 * delivery may already have been accepted when a response times out.
 */
@Injectable()
export class BeOnOtpSender implements OtpSenderPort {
  private readonly logger = new Logger(BeOnOtpSender.name);

  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  async send(phone: string, code: string): Promise<void> {
    const token = this.config.get<AppConfig['sms']>('sms')?.beon?.token;
    if (!token) {
      throw new DomainError(500, 'SMS_PROVIDER_NOT_CONFIGURED', 'خدمة الرسائل النصية غير مُهيّأة حاليًا. تواصل مع الدعم.');
    }

    let httpStatus: number | undefined;
    let messageId: number;
    try {
      const response = await fetch(OTP_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'beon-token': token },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // No recipient profile exists yet at signup, and no name is needed for SMS delivery.
        body: JSON.stringify({ phoneNumber: phone, name: 'Sehtin Plus User', type: 'sms', custom_code: code }),
      });
      httpStatus = response.status;
      if (!response.ok) throw new Error('Request rejected');

      const payload = (await response.json()) as {
        status?: unknown;
        data?: { otp?: unknown; message_id?: number };
      } | null;
      const id = payload?.data?.message_id;
      if (payload?.status !== 200 || payload.data?.otp !== code || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
        throw new Error('Unexpected OTP acknowledgement');
      }
      messageId = id;
    } catch {
      // BeOn echoes the plaintext OTP. Never log its payload, headers, code or phone.
      this.logger.warn({ httpStatus }, 'BeOn OTP request failed');
      throw new ExternalProviderError('BeOn', 502);
    }

    this.logger.log({ messageId }, 'BeOn accepted the SMS OTP request');
  }
}
