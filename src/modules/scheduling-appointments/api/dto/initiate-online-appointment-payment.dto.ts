import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDefined, IsIn, IsOptional, IsString, Matches, ValidateIf, ValidateNested } from 'class-validator';
import { AppointmentPaymentBillingDto } from './appointment-payment-billing.dto';
import { AppointmentPaymentPhoneDto } from './appointment-payment-phone.dto';

// DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا (FAWRY)
// const ONLINE_METHODS = ['CARD', 'FAWRY', 'MOBILE_WALLET'] as const;
// File 12 Part 57: CARD and MOBILE_WALLET, both through Paymob.
const ONLINE_METHODS = ['CARD', 'MOBILE_WALLET'] as const;
const WALLET_PROVIDERS = ['VODAFONE_CASH', 'ETISALAT_CASH', 'ORANGE_CASH'] as const;

/** Egyptian mobile, local (`01XXXXXXXXX`) or E.164 (`+201XXXXXXXXX`) — the number the wallet is registered on. */
const EGYPT_WALLET_MOBILE_PATTERN = /^(?:\+20|0)1[0125]\d{8}$/;

/** File 12 Part 50.1 `POST /v1/appointments/{holdId}/payments`. */
export class InitiateOnlineAppointmentPaymentDto {
  @ApiProperty({ enum: ONLINE_METHODS })
  @IsIn(ONLINE_METHODS)
  method: (typeof ONLINE_METHODS)[number];

  @ApiProperty({ type: AppointmentPaymentPhoneDto })
  @ValidateNested()
  @Type(() => AppointmentPaymentPhoneDto)
  customer: AppointmentPaymentPhoneDto;

  @ApiPropertyOptional({
    type: AppointmentPaymentBillingDto,
    description: 'Required for CARD. Optional for MOBILE_WALLET (Paymob gets placeholders when omitted).',
  })
  @ValidateIf((dto: InitiateOnlineAppointmentPaymentDto) => dto.method === 'CARD' || dto.billingData !== undefined)
  @IsDefined()
  @ValidateNested()
  @Type(() => AppointmentPaymentBillingDto)
  billingData?: AppointmentPaymentBillingDto;

  // DISABLED TEMPORARILY: هذه الميزة ملغاة بشكل مؤقت حاليا
  // @ApiPropertyOptional({ example: '50.00', description: 'Optional partial amount, from the configured minimum (50 EGP) up to the consult fee. Omit to pay in full. Validated server-side; the client never sends the fee or the remaining balance.' })
  // @IsOptional()
  // @IsString()
  // @MaxLength(12)
  // paymentAmount?: string;

  /**
   * Deprecated: Paymob picks the wallet from `walletMobileNumber`, so this
   * is never sent anywhere. Still accepted (the global pipe rejects unknown
   * fields) so older app versions don't start failing validation.
   */
  @ApiPropertyOptional({ enum: WALLET_PROVIDERS, deprecated: true, description: 'Deprecated and ignored — Paymob picks the wallet from walletMobileNumber.' })
  @IsOptional()
  @IsIn(WALLET_PROVIDERS)
  walletProvider?: (typeof WALLET_PROVIDERS)[number];

  @ApiPropertyOptional({
    example: '01012345678',
    description: 'Required when method=MOBILE_WALLET: the number the wallet is registered on (01XXXXXXXXX or +201XXXXXXXXX). Never a PIN/OTP.',
  })
  @ValidateIf((dto: InitiateOnlineAppointmentPaymentDto) => dto.method === 'MOBILE_WALLET' || dto.walletMobileNumber !== undefined)
  @IsString()
  @Matches(EGYPT_WALLET_MOBILE_PATTERN, { message: 'walletMobileNumber must be an Egyptian mobile number, e.g. 01012345678' })
  walletMobileNumber?: string;
}
