import { RequestOtpUseCase } from './request-otp.use-case';

describe('RequestOtpUseCase', () => {
  const now = new Date('2026-11-08T12:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function setup() {
    const prisma = {};
    const otpRequests = { create: jest.fn() };
    const rateLimiter = { consume: jest.fn() };
    const otpProvider = { start: jest.fn(), check: jest.fn() };
    const useCase = new RequestOtpUseCase(prisma as any, otpRequests as any, rateLimiter as any, otpProvider as any);
    return { prisma, otpRequests, rateLimiter, otpProvider, useCase };
  }

  it('429s RATE_LIMITED once the per-phone window is exhausted, without asking the provider for a code', async () => {
    const { rateLimiter, otpProvider, otpRequests, useCase } = setup();
    rateLimiter.consume.mockResolvedValue(false);

    await expect(useCase.execute({ phone: '+201001234567' })).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    expect(otpProvider.start).not.toHaveBeenCalled();
    expect(otpRequests.create).not.toHaveBeenCalled();
  });

  it('starts the OTP with the provider first, then stores the row under the same id with what the provider returned', async () => {
    const { prisma, otpRequests, rateLimiter, otpProvider, useCase } = setup();
    rateLimiter.consume.mockResolvedValue(true);
    otpProvider.start.mockResolvedValue({
      codeHash: null,
      providerRequestId: 'authlie-1',
      expiresAt: new Date(now.getTime() + 300_000),
    });
    otpRequests.create.mockImplementation(async (_db: unknown, params: { id: string }) => ({ id: params.id }));

    const result = await useCase.execute({ phone: '+201001234567', ip: '203.0.113.1' });

    const [{ requestId }] = otpProvider.start.mock.calls[0];
    expect(otpProvider.start).toHaveBeenCalledWith({ requestId, phone: '+201001234567', purpose: 'LOGIN_OR_SIGNUP' });
    expect(otpRequests.create).toHaveBeenCalledWith(prisma, {
      id: requestId,
      phone: '+201001234567',
      codeHash: null,
      providerRequestId: 'authlie-1',
      purpose: 'LOGIN_OR_SIGNUP',
      expiresAt: new Date(now.getTime() + 300_000),
    });
    expect(result).toEqual({ requestId, expiresInSeconds: 300 });
    expect(result).not.toHaveProperty('code');
  });

  it('passes PASSWORD_RESET through to the provider and the stored row', async () => {
    const { otpRequests, rateLimiter, otpProvider, useCase } = setup();
    rateLimiter.consume.mockResolvedValue(true);
    otpProvider.start.mockResolvedValue({ codeHash: 'hashed', providerRequestId: null, expiresAt: new Date(now.getTime() + 300_000) });
    otpRequests.create.mockImplementation(async (_db: unknown, params: { id: string }) => ({ id: params.id }));

    await useCase.execute({ phone: '+201001234567', purpose: 'PASSWORD_RESET' });

    expect(otpProvider.start).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'PASSWORD_RESET' }));
    expect(otpRequests.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ purpose: 'PASSWORD_RESET', codeHash: 'hashed' }));
  });

  it('stores nothing when the provider call fails', async () => {
    const { otpRequests, rateLimiter, otpProvider, useCase } = setup();
    rateLimiter.consume.mockResolvedValue(true);
    otpProvider.start.mockRejectedValue(new Error('provider down'));

    await expect(useCase.execute({ phone: '+201001234567' })).rejects.toThrow('provider down');
    expect(otpRequests.create).not.toHaveBeenCalled();
  });
});
