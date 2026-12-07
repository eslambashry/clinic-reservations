import { PaymobPaymentGatewayAdapter } from './paymob-payment-gateway.adapter';

const CONFIG = {
  apiKey: 'test-api-key',
  integrationIdCard: 'card-int-1',
  integrationIdWallet: 'wallet-int-1',
  iframeId: 'iframe-1',
  hmacSecret: 'test-hmac-secret',
};

function buildAdapter() {
  const configService = { get: jest.fn().mockReturnValue(CONFIG) };
  return new PaymobPaymentGatewayAdapter(configService as any);
}

function mockFetchSequence(bodies: unknown[]) {
  const calls: { url: string; body: any }[] = [];
  let i = 0;
  (global as any).fetch = jest.fn((url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const body = bodies[i++];
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
  });
  return calls;
}

const customer = { firstName: 'Sara Ahmed', lastName: '', email: 'sara@example.com', phone: '+201000000000' };

describe('PaymobPaymentGatewayAdapter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends the caller-computed expiresAt (as remaining seconds) on the payment_keys request — never a fixed constant (File 12 Part 51)', async () => {
    const adapter = buildAdapter();
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    const calls = mockFetchSequence([
      { token: 'auth-token' }, // /api/auth/tokens
      { id: 555 }, // /api/ecommerce/orders
      { token: 'payment-key' }, // /api/acceptance/payment_keys
    ]);

    await adapter.initiateCardPayment({ merchantReference: 'attempt-1', amount: '200.00', currency: 'EGP', customer, expiresAt });

    const paymentKeysCall = calls.find((c) => c.url.includes('/api/acceptance/payment_keys'));
    expect(paymentKeysCall).toBeDefined();
    const sentExpiration = paymentKeysCall!.body.expiration as number;
    // Allow a small tolerance for time elapsed between computing `expiresAt` in the test and the assertion.
    expect(sentExpiration).toBeGreaterThan(895);
    expect(sentExpiration).toBeLessThanOrEqual(900);
  });

  it('clamps to a 60-second floor when expiresAt is already in the past, instead of sending a zero/negative expiration Paymob would reject', async () => {
    const adapter = buildAdapter();
    const expiresAt = new Date(Date.now() - 60_000);
    const calls = mockFetchSequence([
      { token: 'auth-token' },
      { id: 555 },
      { token: 'payment-key' },
    ]);

    await adapter.initiateCardPayment({ merchantReference: 'attempt-1', amount: '200.00', currency: 'EGP', customer, expiresAt });

    const paymentKeysCall = calls.find((c) => c.url.includes('/api/acceptance/payment_keys'));
    expect(paymentKeysCall!.body.expiration).toBe(60);
  });

  it('uses the card integration id and returns the hosted iframe URL', async () => {
    const adapter = buildAdapter();
    const calls = mockFetchSequence([
      { token: 'auth-token' },
      { id: 555 },
      { token: 'payment-key' },
    ]);

    const result = await adapter.initiateCardPayment({
      merchantReference: 'attempt-1',
      amount: '200.00',
      currency: 'EGP',
      customer,
      expiresAt: new Date(Date.now() + 5 * 60_000),
    });

    const paymentKeysCall = calls.find((c) => c.url.includes('/api/acceptance/payment_keys'));
    expect(paymentKeysCall!.body.integration_id).toBe('card-int-1');
    expect(result).toEqual({
      gatewayReference: 'attempt-1',
      redirectUrl: 'https://accept.paymob.com/api/acceptance/iframes/iframe-1?payment_token=payment-key',
    });
  });

  describe('initiateMobileWalletPayment (File 12 Part 57)', () => {
    const walletInput = {
      merchantReference: 'attempt-w',
      amount: '200.00',
      currency: 'EGP',
      customer: { firstName: '', lastName: '', email: '', phone: '+201000000000' },
      expiresAt: new Date(Date.now() + 10 * 60_000),
    };

    it.each([
      ['01012345678', '01012345678'],
      ['+201012345678', '01012345678'],
    ])('pays on the wallet integration with the local number (%s -> %s) and returns Paymob\'s redirect_url', async (sent, expected) => {
      const adapter = buildAdapter();
      const calls = mockFetchSequence([
        { token: 'auth-token' },
        { id: 555 },
        { token: 'payment-key' },
        { redirect_url: 'https://accept.paymob.com/wallet/approve' },
      ]);

      const result = await adapter.initiateMobileWalletPayment({ ...walletInput, walletMobileNumber: sent });

      expect(calls.find((c) => c.url.includes('/api/acceptance/payment_keys'))!.body.integration_id).toBe('wallet-int-1');
      const payCall = calls.find((c) => c.url.includes('/api/acceptance/payments/pay'));
      expect(payCall!.body).toEqual({ source: { identifier: expected, subtype: 'WALLET' }, payment_token: 'payment-key' });
      expect(result).toEqual({ gatewayReference: 'attempt-w', redirectUrl: 'https://accept.paymob.com/wallet/approve' });
    });

    it('fills Paymob billing placeholders when the wallet payment has no billing data', async () => {
      const adapter = buildAdapter();
      const calls = mockFetchSequence([{ token: 'auth-token' }, { id: 555 }, { token: 'payment-key' }, { redirect_url: 'https://x' }]);

      await adapter.initiateMobileWalletPayment({ ...walletInput, walletMobileNumber: '01012345678' });

      const billing = calls.find((c) => c.url.includes('/api/acceptance/payment_keys'))!.body.billing_data;
      expect(billing).toMatchObject({ first_name: 'N/A', last_name: 'N/A', phone_number: '+201000000000' });
      expect(billing.email).toBeTruthy();
    });

    it('fails as 502 GATEWAY_UNAVAILABLE when Paymob returns no redirect_url', async () => {
      const adapter = buildAdapter();
      mockFetchSequence([{ token: 'auth-token' }, { id: 555 }, { token: 'payment-key' }, {}]);

      await expect(adapter.initiateMobileWalletPayment({ ...walletInput, walletMobileNumber: '01012345678' })).rejects.toMatchObject({
        code: 'GATEWAY_UNAVAILABLE',
      });
    });

    it('fails clearly when PAYMOB_INTEGRATION_ID_WALLET is not configured', async () => {
      const configService = { get: jest.fn().mockReturnValue({ ...CONFIG, integrationIdWallet: null }) };
      const adapter = new PaymobPaymentGatewayAdapter(configService as any);

      await expect(adapter.initiateMobileWalletPayment({ ...walletInput, walletMobileNumber: '01012345678' })).rejects.toMatchObject({
        code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        details: { missingEnvVar: 'PAYMOB_INTEGRATION_ID_WALLET' },
      });
    });
  });
});
