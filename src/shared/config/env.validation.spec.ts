import 'reflect-metadata';
import { validateEnv } from './env.validation';

const baseConfig = {
  DATABASE_URL: 'postgresql://app:secret@db.example.test:5432/medsuper?sslmode=require',
  DIRECT_URL: 'postgresql://migrator:secret@db.example.test:5432/medsuper?sslmode=require',
  REDIS_URL: 'rediss://cache.example.test:6379',
  REDIS_ENABLED: 'true',
  JWT_ACCESS_SECRET: 'local-development-secret',
  IMAGEKIT_PRIVATE_KEY: 'local-imagekit-key',
  IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/example',
};

describe('validateEnv release configuration', () => {
  it('keeps local development defaults usable without a browser-origin allowlist', () => {
    expect(
      validateEnv({ ...baseConfig, NODE_ENV: 'development' }).NODE_ENV,
    ).toBe('development');
  });

  it('reports production launch blockers instead of allowing unsafe CORS or weak secrets', () => {
    expect(() =>
      validateEnv({
        ...baseConfig,
        NODE_ENV: 'production',
        REDIS_ENABLED: 'false',
        JWT_ACCESS_SECRET: 'short',
        CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      }),
    ).toThrow(
      /JWT_ACCESS_SECRET must contain at least 32 characters[\s\S]*REDIS_ENABLED must be true[\s\S]*CORS_ALLOWED_ORIGINS must list one or more HTTPS origins[\s\S]*OTP_PROVIDER must be authlie/,
    );
  });

  const releaseConfig = {
    ...baseConfig,
    NODE_ENV: 'production',
    JWT_ACCESS_SECRET: 'release-secret-with-at-least-32-characters',
    CORS_ALLOWED_ORIGINS: 'https://pharmacy.example.test,https://laboratory.example.test',
  };
  const authlieConfig = {
    OTP_PROVIDER: 'authlie',
    AUTHLIE_API_KEY: 'test-authlie-key',
  };

  it('treats an empty OTP_PROVIDER (as written by .env.example) as the dev logging provider', () => {
    expect(validateEnv({ ...baseConfig, NODE_ENV: 'development', OTP_PROVIDER: '' }).OTP_PROVIDER).toBe('');
  });

  it('blocks production while the dev-only logging OTP provider is selected', () => {
    expect(() => validateEnv(releaseConfig)).toThrow('OTP_PROVIDER must be authlie');
  });

  it('boots production once Authlie is selected with an API key', () => {
    expect(validateEnv({ ...releaseConfig, ...authlieConfig }).OTP_PROVIDER).toBe('authlie');
  });

  it('fails fast in any environment when Authlie is selected without an API key', () => {
    expect(() =>
      validateEnv({ ...baseConfig, NODE_ENV: 'development', OTP_PROVIDER: 'authlie' }),
    ).toThrow('AUTHLIE_API_KEY is required when OTP_PROVIDER=authlie');
  });

  it('rejects an OTP provider that no longer exists', () => {
    expect(() => validateEnv({ ...baseConfig, NODE_ENV: 'development', OTP_PROVIDER: 'smsmisr' })).toThrow('Invalid environment configuration');
  });
  it('accepts BeOn in production only with an organization API token', () => {
    expect(validateEnv({ ...releaseConfig, SMS_PROVIDER: 'beon', BEON_OTP_TOKEN: 'test-only' }).SMS_PROVIDER).toBe('beon');
    for (const token of [undefined, ' ', '']) {
      expect(() => validateEnv({ ...releaseConfig, SMS_PROVIDER: 'beon', BEON_OTP_TOKEN: token })).toThrow(
        'BEON_OTP_TOKEN is required',
      );
    }
  });

});
