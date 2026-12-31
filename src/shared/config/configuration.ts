import { AUTH_CONSTANTS } from './constants';

export interface AppConfig {
  nodeEnv: string;
  medicalHistory: { enabled: boolean; encryptionKey: string | null };
  port: number;
  database: {
    url: string;
    directUrl: string;
  };
  redis: {
    url: string;
    enabled: boolean;
    caCert: string | null;
  };
  jwt: {
    accessSecret: string;
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
  };
  /** `null` means no allowlist configured — `main.ts` falls back to reflecting any Origin (dev-only). */
  cors: {
    allowedOrigins: string[] | null;
  };
  imagekit: {
    privateKey: string;
    urlEndpoint: string;
    publicKey: string | null;
  };
  /**
   * File 12 Part 50 / DEC-001: Paymob is the recommended gateway (File 10
   * Part 10) — credentials are not provisioned yet, so every field is
   * `null` until the real env vars are set. `PaymobPaymentGatewayAdapter`
   * throws a clear `PAYMENT_GATEWAY_NOT_CONFIGURED` error at call time (not
   * at boot — these are genuinely optional until Paymob is contracted).
   */
  paymob: {
    apiKey: string | null;
    integrationIdCard: string | null;
    integrationIdWallet: string | null;
    iframeId: string | null;
    hmacSecret: string | null;
  };
  /** File 12 Part 58: which gateway takes NEW `CARD`/`MOBILE_WALLET` payments. Payments already started stay with their own. */
  onlinePayments: { provider: 'paymob' | 'kashier' };
  /** File 12 Part 58: `KashierPaymentGatewayAdapter`. `callbackBaseUrl` is this API's public origin, which Kashier redirects and posts webhooks to. */
  kashier: {
    mode: 'test' | 'live';
    merchantId: string | null;
    apiKey: string | null;
    secretKey: string | null;
    callbackBaseUrl: string | null;
  };
  /**
   * FawryPay direct integration ("PayAtFawry" reference-number API) —
   * `merchantCode`/`secureKey` are optional the same way `paymob.*` is:
   * `FawryPaymentGatewayAdapter` throws `PAYMENT_GATEWAY_NOT_CONFIGURED` at
   * call time, never a fake success, until real credentials exist.
   * `baseUrl` defaults to FawryPay's documented staging host
   * (`atfawry.fawrystaging.com`) when unset — only production needs it set
   * explicitly.
   */
  fawry: {
    merchantCode: string | null;
    secureKey: string | null;
    baseUrl: string | null;
  };
  /** File 12 Part 53: `devices.fcm_token` already commits this codebase to Firebase — optional because a fresh environment won't have a service account yet; `FcmPushNotificationAdapter` fails clearly at call time, not at boot. */
  firebase: {
    projectId: string | null;
    clientEmail: string | null;
    privateKey: string | null;
  };
  /**
   * File 12 Part 54 / `DEC-003`: `provider` picks the OTP sender `identity-auth`
   * binds (SMS Misr is OTP-only; notification SMS stays on the logging
   * sender). `logging` (the default outside production) prints the code
   * instead of sending it. Production requires SMS Misr live or configured BeOn.
   */
  sms: {
    provider: 'logging' | 'smsmisr' | 'beon';
    beon: { token: string | null };
    smsMisr: {
      username: string | null;
      password: string | null;
      sender: string | null;
      otpTemplate: string | null;
      environment: 'test' | 'live';
    };
  }
  scheduling: {
    appointmentEndGraceMinutes: number;
  };
}

export default (): AppConfig => ({
  medicalHistory: {
    enabled: process.env.DOCTOR_MEDICAL_HISTORY_ENABLED === 'true',
    encryptionKey: process.env.MEDICAL_HISTORY_ENCRYPTION_KEY_B64 || null,
  },
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  database: {
    url: process.env.DATABASE_URL as string,
    directUrl: process.env.DIRECT_URL as string,
  },
  redis: {
    url: process.env.REDIS_URL as string,
    enabled: process.env.REDIS_ENABLED === 'true',
    caCert: process.env.REDIS_CA_CERT || null,
  },
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET as string,
    accessTtlSeconds: AUTH_CONSTANTS.ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlSeconds: AUTH_CONSTANTS.REFRESH_TOKEN_TTL_SECONDS,
  },
  cors: {
    allowedOrigins: process.env.CORS_ALLOWED_ORIGINS
      ? process.env.CORS_ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
      : null,
  },
  imagekit: {
    privateKey: process.env.IMAGEKIT_PRIVATE_KEY as string,
    urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT as string,
    publicKey: process.env.IMAGEKIT_PUBLIC_KEY ?? null,
  },
  paymob: {
    apiKey: process.env.PAYMOB_API_KEY ?? null,
    integrationIdCard: process.env.PAYMOB_INTEGRATION_ID_CARD ?? null,
    integrationIdWallet: process.env.PAYMOB_INTEGRATION_ID_WALLET ?? null,
    iframeId: process.env.PAYMOB_IFRAME_ID ?? null,
    hmacSecret: process.env.PAYMOB_HMAC_SECRET ?? null,
  },
  // `||`, not `??`: .env.example ships these as empty strings.
  onlinePayments: { provider: process.env.ONLINE_PAYMENT_PROVIDER === 'kashier' ? 'kashier' : 'paymob' },
  kashier: {
    mode: process.env.KASHIER_MODE === 'live' ? 'live' : 'test',
    merchantId: process.env.KASHIER_MERCHANT_ID || null,
    apiKey: process.env.KASHIER_API_KEY || null,
    secretKey: process.env.KASHIER_SECRET_KEY || null,
    callbackBaseUrl: process.env.KASHIER_CALLBACK_BASE_URL || null,
  },
  fawry: {
    merchantCode: process.env.FAWRY_MERCHANT_CODE ?? null,
    secureKey: process.env.FAWRY_SECURE_KEY ?? null,
    baseUrl: process.env.FAWRY_BASE_URL ?? null,
  },
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID ?? null,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL ?? null,
    // Non-Google hosts may use an escaped PEM; Cloud Run uses its attached service identity through ADC.
    privateKey: process.env.FIREBASE_PRIVATE_KEY ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') : null,
  },
  sms: {
    provider: process.env.SMS_PROVIDER === 'beon' ? 'beon' : process.env.SMS_PROVIDER === 'smsmisr' ? 'smsmisr' : 'logging',
    beon: { token: process.env.BEON_OTP_TOKEN?.trim() || null },
    smsMisr: {
      username: process.env.SMSMISR_USERNAME || null,
      password: process.env.SMSMISR_PASSWORD || null,
      sender: process.env.SMSMISR_SENDER || null,
      otpTemplate: process.env.SMSMISR_OTP_TEMPLATE || null,
      environment: process.env.SMSMISR_ENVIRONMENT === 'live' ? 'live' : 'test',
    },
  },
  scheduling: {
    appointmentEndGraceMinutes: (() => {
      const parsed = Number(process.env.APPOINTMENT_END_GRACE_MINUTES ?? '30');
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30;
    })(),
  },
});
