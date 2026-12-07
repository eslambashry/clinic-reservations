import { OTP_CONSTANTS } from './otp.constants';
import { OtpValidationRecord, validateOtpCode } from './otp-verification.util';

describe('validateOtpCode', () => {
  const now = new Date('2026-11-08T12:00:00.000Z');
  const record: OtpValidationRecord = {
    id: 'request-1',
    code_hash: null,
    provider_request_id: 'authlie-1',
    purpose: 'LOGIN_OR_SIGNUP',
    attempts: 0,
    consumed_at: null,
    expires_at: new Date(now.getTime() + 60_000),
  };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function deps(outcome: string) {
    return {
      checkCode: jest.fn().mockResolvedValue(outcome),
      incrementAttempts: jest.fn().mockResolvedValue({ attempts: 1 }),
    };
  }

  it('resolves on MATCH without counting an attempt', async () => {
    const d = deps('MATCH');
    await expect(validateOtpCode(record, { code: '123456' }, d)).resolves.toBeUndefined();
    expect(d.checkCode).toHaveBeenCalledWith(record, '123456');
    expect(d.incrementAttempts).not.toHaveBeenCalled();
  });

  it.each([
    ['EXPIRED', 'CODE_EXPIRED', 410],
    ['LOCKED', 'TOO_MANY_ATTEMPTS', 423],
    ['INVALID', 'INVALID_CODE', 400],
  ])('maps a provider %s to %s without counting an attempt', async (outcome, code, httpStatus) => {
    const d = deps(outcome);
    await expect(validateOtpCode(record, { code: '123456' }, d)).rejects.toMatchObject({ code, httpStatus });
    expect(d.incrementAttempts).not.toHaveBeenCalled();
  });

  it('never asks the provider about a request that is already dead locally', async () => {
    const expired = deps('MATCH');
    await expect(
      validateOtpCode({ ...record, expires_at: new Date(now.getTime() - 1) }, { code: '123456' }, expired),
    ).rejects.toMatchObject({ code: 'CODE_EXPIRED' });

    const exhausted = deps('MATCH');
    await expect(
      validateOtpCode({ ...record, attempts: OTP_CONSTANTS.MAX_VERIFY_ATTEMPTS }, { code: '123456' }, exhausted),
    ).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS' });

    expect(expired.checkCode).not.toHaveBeenCalled();
    expect(exhausted.checkCode).not.toHaveBeenCalled();
  });

  it('enforces purpose only when one is given', async () => {
    await expect(validateOtpCode(record, { code: '123456', purpose: 'PASSWORD_RESET' }, deps('MATCH'))).rejects.toMatchObject({
      code: 'INVALID_CODE',
    });
    await expect(validateOtpCode(record, { code: '123456' }, deps('MATCH'))).resolves.toBeUndefined();
  });
});
