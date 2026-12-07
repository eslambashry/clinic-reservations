import { Injectable } from '@nestjs/common';
import { SmsChannelUnavailableError, SmsSenderPort } from '../application/ports/sms-sender.port';

/**
 * Placeholder `SmsSenderPort` binding: notification SMS has no provider (File
 * 12 Part 56: OTP is the only paid channel). Unlike `identity-auth`'s dev-only
 * `LoggingOtpProvider`, it never pretends to deliver: a `TRANSACTIONAL`/
 * `SAFETY_CRITICAL` SMS row must end `FAILED`, not `SENT`, when nothing
 * reached the patient — and the phone number and clinical text stay out of
 * application logs. Swap the `SMS_SENDER` binding once a provider exists.
 */
@Injectable()
export class LoggingSmsSender implements SmsSenderPort {
  async send(_phone: string, _message: string): Promise<void> {
    throw new SmsChannelUnavailableError();
  }
}
