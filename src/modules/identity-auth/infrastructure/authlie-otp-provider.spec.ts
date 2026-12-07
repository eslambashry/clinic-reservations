import { AuthlieOtpProvider } from './authlie-otp-provider';

/** Never calls the real API (each real request places a paid call). */
describe('AuthlieOtpProvider', () => {
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  function provider() {
    const config = { get: () => ({ provider: 'authlie', authlie: { apiKey: 'test-key', baseUrl: 'https://authlie.example.test' } }) };
    return new AuthlieOtpProvider(config as any);
  }

  function respond(status: number, body: unknown) {
    fetchMock.mockResolvedValue({ status, json: async () => body });
  }

  describe('start', () => {
    const input = { requestId: 'our-request-1', phone: '+201001234567', purpose: 'LOGIN_OR_SIGNUP' as const };

    it('requests a 6-digit Arabic call with our id as client_reference and stores Authlie\'s id and expiry', async () => {
      respond(201, { id: 'authlie-1', status: 'calling', expires_at: '2026-11-08T12:05:00Z' });

      const started = await provider().start(input);

      expect(started).toEqual({ codeHash: null, providerRequestId: 'authlie-1', expiresAt: new Date('2026-11-08T12:05:00Z') });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://authlie.example.test/v1/otp/request');
      expect(init.headers).toMatchObject({ Authorization: 'Bearer test-key', 'Content-Type': 'application/json' });
      expect(JSON.parse(init.body)).toEqual({
        phone_number: '+201001234567',
        code_length: 6,
        locale: 'ar',
        client_reference: 'our-request-1',
      });
    });

    it('accepts 200 (same number within 10 s returns the call already in progress)', async () => {
      respond(200, { id: 'authlie-1', expires_at: '2026-11-08T12:05:00Z' });
      await expect(provider().start(input)).resolves.toMatchObject({ providerRequestId: 'authlie-1' });
    });

    it('maps 422 to 400 INVALID_PHONE and 429 to 429 RATE_LIMITED', async () => {
      respond(422, { error: { code: 'phone_not_egypt' } });
      await expect(provider().start(input)).rejects.toMatchObject({ code: 'INVALID_PHONE', httpStatus: 400 });

      respond(429, { error: { code: 'rate_limited' } });
      await expect(provider().start(input)).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    });

    it('surfaces a bad key, server error, or network failure as 502 GATEWAY_UNAVAILABLE', async () => {
      respond(401, { error: { code: 'invalid_api_key' } });
      await expect(provider().start(input)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE', httpStatus: 502 });

      fetchMock.mockRejectedValue(new Error('timeout'));
      await expect(provider().start(input)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE', httpStatus: 502 });
    });
  });

  describe('check', () => {
    const record = { code_hash: null, provider_request_id: 'authlie-1' };

    it('sends Authlie\'s id with the typed code and maps verified: true to MATCH', async () => {
      respond(200, { verified: true, id: 'authlie-1' });

      await expect(provider().check(record, '482913')).resolves.toBe('MATCH');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://authlie.example.test/v1/otp/verify');
      expect(JSON.parse(init.body)).toEqual({ id: 'authlie-1', code: '482913' });
    });

    it('maps a wrong code to MISMATCH, or LOCKED when no attempts remain', async () => {
      respond(200, { verified: false, attempts_remaining: 3 });
      await expect(provider().check(record, '000000')).resolves.toBe('MISMATCH');

      respond(200, { verified: false, attempts_remaining: 0 });
      await expect(provider().check(record, '000000')).resolves.toBe('LOCKED');
    });

    it.each([
      [404, 'INVALID'],
      [409, 'EXPIRED'],
      [410, 'EXPIRED'],
      [423, 'LOCKED'],
    ])('maps HTTP %i to %s', async (status, outcome) => {
      respond(status, { error: { code: 'x' } });
      await expect(provider().check(record, '000000')).resolves.toBe(outcome);
    });

    it('returns INVALID without calling Authlie for a row it did not start', async () => {
      await expect(provider().check({ code_hash: 'hash', provider_request_id: null }, '123456')).resolves.toBe('INVALID');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('surfaces a server error as 502 GATEWAY_UNAVAILABLE', async () => {
      respond(500, {});
      await expect(provider().check(record, '123456')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE', httpStatus: 502 });
    });
  });
});
