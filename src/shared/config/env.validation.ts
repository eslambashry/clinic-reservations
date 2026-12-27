import { Type, plainToInstance } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Min, validateSync } from 'class-validator';

enum NodeEnv {
  Development = 'development',
  Test = 'test',
  Staging = 'staging',
  Production = 'production',
}

/**
 * Fails fast at boot if a required env var is missing/malformed, instead of
 * surfacing as a runtime error the first time a request needs it.
 */
class EnvironmentVariables {
  @IsEnum(NodeEnv)
  @IsOptional()
  NODE_ENV: NodeEnv = NodeEnv.Development;

  @IsIn(['true', 'false'])
  @IsOptional()
  GUEST_BOOKINGS_ENABLED?: string;

  // `@Type(() => Number)` explicitly, not relying on class-transformer's
  // `enableImplicitConversion` design-type reflection: that path depends on
  // `emitDecoratorMetadata`, which `tsx`/esbuild (the dev-loop transpiler,
  // `start:dev`) doesn't implement — plainToInstance silently left PORT as
  // the raw string "3000" under `tsx`, failing `@IsInt()`/`@Min(1)` even
  // though the identical code worked once actually compiled by `tsc`.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  PORT: number = 3000;

  /** Pooled connection (PgBouncer, sslmode=require) — File 11 Part 08, `src/db/client.ts`. */
  @IsString()
  DATABASE_URL: string;

  /** Direct connection, used by Prisma Migrate only. */
  @IsString()
  DIRECT_URL: string;

  @IsString()
  REDIS_URL: string;

  /** Optional trusted Redis server CA certificate for managed TLS Redis. */
  @IsString()
  @IsOptional()
  REDIS_CA_CERT?: string;

  @IsIn(['true', 'false'])
  REDIS_ENABLED: string;

  /** Signs/verifies short-lived access JWTs (File 11 Part 07.1). Refresh tokens are opaque, not JWT — no secret needed for those; they're hashed with deterministic SHA-256 for lookup, not argon2 (see `identity-auth/domain/refresh-token.util.ts`). */
  @IsString()
  JWT_ACCESS_SECRET: string;

  /**
   * Comma-separated allowlist of browser origins allowed to call the API
   * (e.g. `https://app.medsuper.example,https://admin.medsuper.example`).
   * Optional in development: unset means "reflect any Origin"
   * (`src/main.ts`) so local browser clients can use arbitrary ports.
   * Production requires an explicit list of HTTPS origins.
   */
  @IsString()
  @IsOptional()
  CORS_ALLOWED_ORIGINS?: string;

  /**
   * ImageKit (`DEC-009` — object storage vendor, File 12 Part 12) — private
   * API key, used server-side to authenticate uploads and to sign private-file
   * URLs (`src/shared/kernel/storage/imagekit-storage.adapter.ts`). Never
   * logged, never sent to a client.
   */
  @IsString()
  IMAGEKIT_PRIVATE_KEY: string;

  /** Public delivery endpoint (e.g. `https://ik.imagekit.io/<id>`) — used to build both public and signed URLs. */
  @IsString()
  IMAGEKIT_URL_ENDPOINT: string;

  /** Not used server-side today (all uploads are server-side, authenticated by `IMAGEKIT_PRIVATE_KEY`) — kept for a future client-side/direct-upload flow. */
  @IsString()
  @IsOptional()
  IMAGEKIT_PUBLIC_KEY?: string;

  /**
   * Paymob (`DEC-001`, File 12 Part 50) — all optional, unlike the
   * `IMAGEKIT_*` vars above: DEC-001 is still `Open` (File 10 Part 10,
   * "recommended: Paymob," not yet contracted), so the process must still
   * boot without these. `PaymobPaymentGatewayAdapter` fails fast with a
   * clear `PAYMENT_GATEWAY_NOT_CONFIGURED` error the first time an online
   * payment is actually attempted without them, rather than pretending to
   * succeed.
   */
  @IsString()
  @IsOptional()
  PAYMOB_API_KEY?: string;

  /** Card integration ID from the Paymob dashboard (Developers → Payment Integrations). */
  @IsString()
  @IsOptional()
  PAYMOB_INTEGRATION_ID_CARD?: string;

  /** Mobile Wallet integration ID from the same Paymob page (File 12 Part 57). */
  @IsString()
  @IsOptional()
  PAYMOB_INTEGRATION_ID_WALLET?: string;

  /** Hosted card iframe id (Paymob dashboard) — builds the `redirectUrl` returned for `CARD` payments. */
  @IsString()
  @IsOptional()
  PAYMOB_IFRAME_ID?: string;

  /** HMAC secret used to verify `POST /v1/webhooks/payments/paymob` authenticity — never trust an unverified webhook body. */
  @IsString()
  @IsOptional()
  PAYMOB_HMAC_SECRET?: string;

  /**
   * File 12 Part 58: gateway for new `CARD`/`MOBILE_WALLET` payments.
   * Unset/empty means `paymob`. Choosing `kashier` requires every `KASHIER_*`
   * value at boot, like `SMS_PROVIDER=smsmisr`: a chosen gateway without
   * credentials would otherwise only fail on the first patient's payment.
   */
  @IsIn(['', 'paymob', 'kashier'])
  @IsOptional()
  ONLINE_PAYMENT_PROVIDER?: '' | 'paymob' | 'kashier';

  /** `test` (default) or `live`. Selects Kashier's hosts and must match the mode the keys were created in. */
  @IsIn(['', 'test', 'live'])
  @IsOptional()
  KASHIER_MODE?: '' | 'test' | 'live';

  /** `MID-…`, shown under the account name in the Kashier dashboard. */
  @IsString()
  @IsOptional()
  KASHIER_MERCHANT_ID?: string;

  /** Payment API Key — also the key that signs Kashier's webhooks. */
  @IsString()
  @IsOptional()
  KASHIER_API_KEY?: string;

  /** Secret Key (`ksk_test_…` / `ksk_live_…`) — server-to-server only. */
  @IsString()
  @IsOptional()
  KASHIER_SECRET_KEY?: string;

  /** Public HTTPS origin of this API, e.g. `https://api.example.com` — Kashier redirects the patient and posts webhooks here. */
  @IsString()
  @IsOptional()
  KASHIER_CALLBACK_BASE_URL?: string;

  /**
   * FawryPay direct integration (`FawryPaymentGatewayAdapter`) — optional,
   * same reasoning as `PAYMOB_*`: fails clearly at call time with
   * `PAYMENT_GATEWAY_NOT_CONFIGURED` rather than pretending to succeed.
   * Merchant code from FawryPay account setup.
   */
  @IsString()
  @IsOptional()
  FAWRY_MERCHANT_CODE?: string;

  /** FawryPay secure key — used server-side only to compute request/webhook signatures, never sent to any client. */
  @IsString()
  @IsOptional()
  FAWRY_SECURE_KEY?: string;

  /** Defaults to FawryPay's staging host (`atfawry.fawrystaging.com`) when unset — set explicitly for production. */
  @IsString()
  @IsOptional()
  FAWRY_BASE_URL?: string;

  /** Firebase project used for FCM; optional for environments without push delivery. */
  @IsString()
  @IsOptional()
  FIREBASE_PROJECT_ID?: string;

  @IsString()
  @IsOptional()
  FIREBASE_CLIENT_EMAIL?: string;

  /** Optional non-Google-host service-account PEM; Cloud Run should use ADC instead. */
  @IsString()
  @IsOptional()
  FIREBASE_PRIVATE_KEY?: string;

  /**
   * File 12 Part 54 / `DEC-003`: which OTP sender to bind. Unset/empty
   * means `logging` (dev-only — prints codes to the log). Choosing
   * `smsmisr` requires the `SMSMISR_*` username/password/sender at boot, in
   * every environment — an explicitly chosen provider with no credentials
   * would otherwise only fail on the first OTP request.
   */
  @IsIn(['', 'logging', 'smsmisr', 'beon'])
  @IsOptional()
  SMS_PROVIDER?: '' | 'logging' | 'smsmisr' | 'beon';

  /** Organization API token for the BeOn OTP endpoint, not the SMS Inbox webhook token. */
  @IsString()
  @IsOptional()
  BEON_OTP_TOKEN?: string;

  /** SMS Misr `environment`: `test` (default — nothing is delivered) or `live` (needs an approved sender + template). */
  @IsIn(['', 'test', 'live'])
  @IsOptional()
  SMSMISR_ENVIRONMENT?: '' | 'test' | 'live';

  /** From the SMS Misr console's API settings — not the account login. */
  @IsString()
  @IsOptional()
  SMSMISR_USERNAME?: string;

  @IsString()
  @IsOptional()
  SMSMISR_PASSWORD?: string;

  /** Sender Token of the approved sender name. */
  @IsString()
  @IsOptional()
  SMSMISR_SENDER?: string;

  /**
   * Token of the one approved OTP template, shared by login/signup and
   * password-reset codes. Optional: unset means OTPs go out as free text
   * through SMS Misr's SMS API (for use while the template awaits approval).
   */
  @IsString()
  @IsOptional()
  SMSMISR_OTP_TEMPLATE?: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @IsOptional()
  APPOINTMENT_END_GRACE_MINUTES: number = 30;
}

function smsMisrConfigErrors(env: EnvironmentVariables): string[] {
  const required = ['SMSMISR_USERNAME', 'SMSMISR_PASSWORD', 'SMSMISR_SENDER'] as const;
  return required.filter((name) => !env[name]).map((name) => `${name} is required when SMS_PROVIDER=smsmisr`);
}

function kashierConfigErrors(env: EnvironmentVariables): string[] {
  const required = ['KASHIER_MERCHANT_ID', 'KASHIER_API_KEY', 'KASHIER_SECRET_KEY', 'KASHIER_CALLBACK_BASE_URL'] as const;
  const errors = required.filter((name) => !env[name]?.trim()).map((name) => `${name} is required when ONLINE_PAYMENT_PROVIDER=kashier`);
  if (env.KASHIER_CALLBACK_BASE_URL?.trim() && !isHttpsOrigin(env.KASHIER_CALLBACK_BASE_URL)) {
    errors.push('KASHIER_CALLBACK_BASE_URL must be an HTTPS origin without a path (Kashier cannot reach anything else)');
  }
  // Test mode books real appointments against test cards, so production has to ask for it by name.
  if (env.NODE_ENV === NodeEnv.Production && !env.KASHIER_MODE) {
    errors.push('KASHIER_MODE must be set explicitly (test or live) in production');
  }
  return errors;
}

function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function validateEnv(config: Record<string, unknown>): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    const messages = errors
      .map((error) => Object.values(error.constraints ?? {}).join(', '))
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${messages}`);
  }

  if (validated.SMS_PROVIDER === 'smsmisr') {
    const smsMisrErrors = smsMisrConfigErrors(validated);
    if (smsMisrErrors.length > 0) {
      throw new Error(`Invalid environment configuration:\n${smsMisrErrors.join('\n')}`);
    }
  }
  if (validated.SMS_PROVIDER === 'beon' && !validated.BEON_OTP_TOKEN?.trim()) {
    throw new Error('Invalid environment configuration: BEON_OTP_TOKEN is required when SMS_PROVIDER=beon');
  }
  if (validated.ONLINE_PAYMENT_PROVIDER === 'kashier') {
    const kashierErrors = kashierConfigErrors(validated);
    if (kashierErrors.length > 0) {
      throw new Error(`Invalid environment configuration:\n${kashierErrors.join('\n')}`);
    }
  }
  if (validated.NODE_ENV === NodeEnv.Production) {
    const blockers: string[] = [];
    if (validated.JWT_ACCESS_SECRET.length < 32) {
      blockers.push('JWT_ACCESS_SECRET must contain at least 32 characters');
    }
    if (validated.REDIS_ENABLED !== 'true') {
      blockers.push('REDIS_ENABLED must be true');
    }

    const allowedOrigins = (validated.CORS_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    const invalidOrigins = allowedOrigins.some((origin) => {
      try {
        const url = new URL(origin);
        return (
          url.protocol !== 'https:' ||
          !url.host ||
          url.username.length > 0 ||
          url.password.length > 0 ||
          url.pathname !== '/' ||
          url.search.length > 0 ||
          url.hash.length > 0
        );
      } catch {
        return true;
      }
    });
    if (allowedOrigins.length === 0 || invalidOrigins) {
      blockers.push(
        'CORS_ALLOWED_ORIGINS must list one or more HTTPS origins without paths',
      );
    }

    // LoggingOtpSender would silently swallow every OTP in production.
    if (validated.SMS_PROVIDER !== 'smsmisr' && validated.SMS_PROVIDER !== 'beon') {
      blockers.push('SMS_PROVIDER must be smsmisr or beon (the logging OTP sender is development-only)');
    } else if (validated.SMS_PROVIDER === 'smsmisr' && validated.SMSMISR_ENVIRONMENT !== 'live') {
      // SMS Misr's test environment accepts requests but delivers nothing.
      blockers.push('SMSMISR_ENVIRONMENT must be live (the test environment delivers no SMS)');
    }

    if (blockers.length > 0) {
      throw new Error(
        `Production startup is blocked:\n- ${blockers.join('\n- ')}`,
      );
    }
  }

  return validated;
}
