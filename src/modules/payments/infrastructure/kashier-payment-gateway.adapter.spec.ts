import { createHmac } from 'node:crypto';
import { KashierPaymentGatewayAdapter } from './kashier-payment-gateway.adapter';

const API_KEY = '11111';
const ATTEMPT_ID = '3d0b0a52-6c1e-4d7a-9b0f-1a2b3c4d5e6f';

const CONFIG = {
  mode: 'test',
  merchantId: 'MID-1-1',
  apiKey: API_KEY,
  secretKey: 'ksk_test_x',
  callbackBaseUrl: 'https://api.example.test',
};

function buildAdapter(overrides: Partial<Record<keyof typeof CONFIG, string | null>> = {}) {
  const adapter = new KashierPaymentGatewayAdapter({ get: () => ({ ...CONFIG, ...overrides }) } as any);
  jest.spyOn((adapter as any).logger, 'error').mockImplementation();
  return adapter;
}

/** The worked example from https://developers.kashier.io/docs/webhooks, digest included. */
const DOCS_DATA = {
  amount: 1,
  channel: 'online | e-commerce',
  currency: 'EGP',
  kashierOrderId: '9ad06b17-755b-4e21-9774-aff3e2726ac9',
  merchantOrderId: '1653481557813',
  method: 'card',
  orderReference: 'TEST-ORD-38855',
  status: 'SUCCESS',
  transactionId: 'TX-249893963',
  transactionResponseCode: '00',
  signatureKeys: [
    'amount', 'channel', 'currency', 'kashierOrderId', 'merchantOrderId',
    'method', 'orderReference', 'status', 'transactionId', 'transactionResponseCode',
  ],
};
const DOCS_SIGNATURE = '9610477b2255b2a8ef84fd89adfaa5f1305ff9c20324205851890f1ea03109f4';

describe('KashierPaymentGatewayAdapter', () => {
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  const respond = (body: unknown, status = 200) =>
    fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as any;
  });
  afterAll(() => {
    global.fetch = originalFetch;
  });

  const input = {
    merchantReference: ATTEMPT_ID,
    amount: '12.5',
    currency: 'EGP',
    customer: { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', phone: '+201000000000' },
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
  };

  describe('creating a session', () => {
    const sessionUrl = 'https://payments.kashier.io/sessions/s-1#kcs_test_secret';

    it('opens one card session per attempt and returns sessionUrl untouched', async () => {
      respond({ sessionId: 's-1', sessionUrl });

      await expect(buildAdapter().initiateCardPayment(input)).resolves.toEqual({
        gatewayReference: ATTEMPT_ID,
        gatewaySessionId: 's-1',
        redirectUrl: sessionUrl,
      });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://test-api.kashier.io/v3/payment/sessions');
      expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'ksk_test_x', 'api-key': API_KEY } });
      expect(JSON.parse(init.body)).toMatchObject({
        merchantId: 'MID-1-1',
        order: ATTEMPT_ID,
        amount: '12.50',
        currency: 'EGP',
        expireAt: '2030-01-01T00:00:00.000Z',
        maxFailureAttempts: 1,
        allowedMethods: 'card',
        merchantRedirect: 'https://api.example.test/v1/payments/kashier/return',
        serverWebhook: 'https://api.example.test/v1/webhooks/payments/kashier',
        customer: { email: 'sara@example.com' },
      });
      // Only the email is needed; name and phone stay here.
      expect(init.body).not.toMatch(/Sara|Ahmed|201000000000/);
    });

    it('offers only the wallet for MOBILE_WALLET, on the live host in live mode', async () => {
      respond({ sessionId: 's-2', sessionUrl });
      await buildAdapter({ mode: 'live', callbackBaseUrl: 'https://api.example.test/' }).initiateMobileWalletPayment({
        ...input,
        customer: { ...input.customer, email: '' },
        walletMobileNumber: '01001001001',
      });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.kashier.io/v3/payment/sessions');
      expect(JSON.parse(init.body)).toMatchObject({
        allowedMethods: 'wallet',
        merchantRedirect: 'https://api.example.test/v1/payments/kashier/return',
        customer: { email: 'na@medsuper.example' },
      });
    });

    it.each([
      ['an HTTP error', { message: 'nope' }, 401],
      ['a response without sessionUrl', { sessionId: 's-1' }, 200],
    ])('fails with GATEWAY_UNAVAILABLE on %s', async (_name, body, status) => {
      respond(body, status as number);
      await expect(buildAdapter().initiateCardPayment(input)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    });

    it.each(['merchantId', 'apiKey', 'secretKey', 'callbackBaseUrl'] as const)('refuses to call Kashier without %s', async (key) => {
      await expect(buildAdapter({ [key]: null }).initiateCardPayment(input)).rejects.toMatchObject({ code: 'PAYMENT_GATEWAY_NOT_CONFIGURED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('verifyWebhookSignature', () => {
    const adapter = buildAdapter();
    const sign = (payload: string) => createHmac('sha256', API_KEY).update(payload).digest('hex');

    it("accepts Kashier's published example, whatever order the keys arrive in", () => {
      expect(adapter.verifyWebhookSignature({ event: 'pay', data: DOCS_DATA }, DOCS_SIGNATURE)).toBe(true);
      const reversed = { ...DOCS_DATA, signatureKeys: [...DOCS_DATA.signatureKeys].reverse() };
      expect(adapter.verifyWebhookSignature({ event: 'pay', data: reversed }, DOCS_SIGNATURE.toUpperCase())).toBe(true);
    });

    it.each([
      ['amount', 1000],
      ['status', 'FAILURE'],
      ['merchantOrderId', 'someone-elses-order'],
    ])('rejects a changed %s', (key, value) => {
      expect(adapter.verifyWebhookSignature({ event: 'pay', data: { ...DOCS_DATA, [key]: value } }, DOCS_SIGNATURE)).toBe(false);
    });

    it.each([
      ['no header', { data: DOCS_DATA }, undefined],
      ['a non-hex header', { data: DOCS_DATA }, 'not-hex'],
      ['no data', {}, DOCS_SIGNATURE],
      ['no signatureKeys', { data: { ...DOCS_DATA, signatureKeys: undefined } }, DOCS_SIGNATURE],
    ])('rejects %s', (_name, body, header) => {
      expect(adapter.verifyWebhookSignature(body as any, header)).toBe(false);
    });

    it('rejects, without throwing, when Kashier is not configured', () => {
      expect(buildAdapter({ apiKey: null }).verifyWebhookSignature({ event: 'pay', data: DOCS_DATA }, DOCS_SIGNATURE)).toBe(false);
    });

    it('rejects a valid signature that does not cover the fields we act on', () => {
      const data = { ...DOCS_DATA, status: 'SUCCESS', signatureKeys: ['currency'] };
      expect(adapter.verifyWebhookSignature({ event: 'pay', data }, sign('currency=EGP'))).toBe(false);
    });

    it('rejects the signed redirect query, which the payer can see, replayed as a webhook', () => {
      // Kashier signs the redirect with the same key. Smuggled in as one "key", it reproduces that exact string.
      const redirect = 'paymentStatus=FAILURE&merchantOrderId=mine&transactionId=TX-1&amount=1&currency=EGP';
      const smuggledKey = redirect.slice(0, redirect.lastIndexOf('='));
      const data = { ...DOCS_DATA, [smuggledKey]: 'EGP', signatureKeys: [smuggledKey] };
      expect(adapter.verifyWebhookSignature({ event: 'pay', data }, sign(redirect))).toBe(false);
    });
  });

  describe('parseWebhookEvent', () => {
    const adapter = buildAdapter();
    const parse = (event: string, data: object = {}) => adapter.parseWebhookEvent({ event, data: { ...DOCS_DATA, ...data } });

    it('reads a successful payment, converting major units to cents', () => {
      expect(parse('pay', { amount: 11179.51 })).toEqual({
        gatewayReference: '1653481557813',
        gatewayTransactionId: 'TX-249893963',
        idempotencyKey: 'kashier:TX-249893963:SUCCESS',
        success: true,
        ignored: false,
        failureCode: undefined,
        amountCents: 1117951,
        currency: 'EGP',
      });
    });

    it('reads a declined payment as a failure with its response code', () => {
      expect(parse('pay', { status: 'FAILURE', transactionResponseCode: '05' })).toMatchObject({ success: false, ignored: false, failureCode: '05' });
    });

    it.each([
      ['refund', 'SUCCESS'],
      ['void', 'SUCCESS'],
      ['authorize', 'SUCCESS'],
      ['pay', 'PENDING'],
    ])('ignores %s / %s: it is not a payment outcome', (event, status) => {
      expect(parse(event, { status }).ignored).toBe(true);
    });

    it('gives PENDING and SUCCESS of one transaction different idempotency keys', () => {
      expect(parse('pay', { status: 'PENDING' }).idempotencyKey).not.toBe(parse('pay').idempotencyKey);
    });

    it.each([{ merchantOrderId: undefined }, { transactionId: undefined }])('rejects a payload without its ids (%j)', (data) => {
      expect(() => parse('pay', data)).toThrow(expect.objectContaining({ code: 'WEBHOOK_PAYLOAD_INVALID' }));
    });
  });

  describe('queryTransaction', () => {
    const paid = {
      merchantOrderId: ATTEMPT_ID,
      orderId: 'k-1',
      status: 'CAPTURED',
      order: { amount: 12.5, currency: 'EGP' },
      transactions: [
        { operation: '3dsecure_verify', status: 'SUCCESS', transactionId: 'TX-0' },
        { operation: 'pay', status: 'SUCCESS', transactionId: 'TX-1', amount: 12.5, currency: 'EGP' },
      ],
    };

    it('reports a captured order as PAID with the same idempotency key its webhook would use', async () => {
      respond({ data: [paid] });
      const adapter = buildAdapter();
      const result = await adapter.queryTransaction(ATTEMPT_ID);

      expect(fetchMock.mock.calls[0][0]).toBe(`https://test-api.kashier.io/v3/payment/orders?search=${ATTEMPT_ID}`);
      expect(result).toMatchObject({ status: 'PAID', event: { gatewayReference: ATTEMPT_ID, success: true, amountCents: 1250, currency: 'EGP' } });
      const webhook = adapter.parseWebhookEvent({ event: 'pay', data: { ...DOCS_DATA, transactionId: 'TX-1' } });
      expect(result.event?.idempotencyKey).toBe(webhook.idempotencyKey);
      expect(result.event?.gatewayTransactionId).toBe('TX-1');
    });

    it('ignores partial matches: the search endpoint is not an exact lookup', async () => {
      respond({ data: [{ ...paid, merchantOrderId: `${ATTEMPT_ID}-2` }] });
      await expect(buildAdapter().queryTransaction(ATTEMPT_ID)).resolves.toEqual({ status: 'NOT_FOUND' });
    });

    it.each(['FAILED', 'REJECTED', 'EXPIRED', 'CANCELLED'])('reports %s as FAILED', async (status) => {
      respond({ data: [{ ...paid, status, transactions: [{ operation: 'pay', status: 'FAILURE', transactionId: 'TX-9', transactionResponseCode: '51' }] }] });
      await expect(buildAdapter().queryTransaction(ATTEMPT_ID)).resolves.toMatchObject({
        status: 'FAILED',
        event: { success: false, failureCode: '51', gatewayTransactionId: 'TX-9', idempotencyKey: 'kashier:TX-9:FAILURE' },
      });
    });

    it.each(['INITIATED', 'AUTHORIZED', 'SOMETHING_NEW'])('keeps %s PENDING rather than guessing', async (status) => {
      respond({ data: [{ ...paid, status }] });
      await expect(buildAdapter().queryTransaction(ATTEMPT_ID)).resolves.toMatchObject({ status: 'PENDING' });
    });

    it('throws, never PENDING, when a captured order lacks its payment details, so cleanup cannot expire paid money', async () => {
      respond({ data: [{ ...paid, order: undefined, transactions: [] }] });
      await expect(buildAdapter().queryTransaction(ATTEMPT_ID)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    });

    it('throws when the lookup itself is malformed, never NOT_FOUND', async () => {
      respond({ message: 'odd' });
      await expect(buildAdapter().queryTransaction(ATTEMPT_ID)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    });
  });

  describe('refund', () => {
    const order = { merchantOrderId: ATTEMPT_ID, orderId: 'k-1', status: 'CAPTURED', transactions: [{ operation: 'pay', status: 'SUCCESS', transactionId: 'TX-1' }] };

    it("refunds the pay transaction on Kashier's own order id", async () => {
      respond({ data: [order] });
      // As the sandbox answered on 2026-12-24.
      respond({ status: 'SUCCESS', response: { status: 'REFUNDED', result: 'SUCCESS', operation: 'refund', transactionId: 'TX-R', amount: 12, totalRefundedAmount: 12 } });

      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00')).resolves.toEqual({ gatewayRefundReference: 'TX-R' });
      const [url, init] = fetchMock.mock.calls[1];
      expect(url).toBe('https://test-fep.kashier.io/v3/orders/k-1');
      expect(init.method).toBe('PUT');
      expect(JSON.parse(init.body)).toEqual({ apiOperation: 'REFUND', transaction: { amount: 12, targetTransactionId: 'TX-1' } });
    });

    it('targets the recorded transaction, and lets Kashier pick it when none is known', async () => {
      respond({ data: [order] });
      respond({ response: { status: 'REFUNDED' } });
      await buildAdapter().refund(ATTEMPT_ID, '12.00', 'TX-RECORDED');
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).transaction).toEqual({ amount: 12, targetTransactionId: 'TX-RECORDED' });

      fetchMock.mockReset();
      respond({ data: [{ ...order, transactions: [{ operation: 'pay', status: 'SUCCESS' }] }] });
      respond({ response: { status: 'SUCCESS' } });
      await buildAdapter().refund(ATTEMPT_ID, '12.00');
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).transaction).toEqual({ amount: 12 });
    });

    const withReturn = (transaction: object) => ({ data: [{ ...order, transactions: [...order.transactions, transaction] }] });

    it.each([
      ['refund', 12],
      ['refund', undefined],
      ['void', '12.00'],
    ])('never refunds twice: an earlier %s of %s counts as done', async (operation, amount) => {
      respond(withReturn({ operation, status: 'SUCCESS', transactionId: 'TX-R', amount }));
      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00', 'TX-1')).resolves.toEqual({ gatewayRefundReference: 'TX-R' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['still pending', { operation: 'refund', status: 'PENDING', amount: 12 }],
      ['only partial', { operation: 'partial_refund', status: 'SUCCESS', amount: 5 }],
    ])('neither completes nor resends when an earlier refund is %s', async (_name, transaction) => {
      respond(withReturn(transaction));
      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('tries again after an earlier refund failed', async () => {
      respond(withReturn({ operation: 'refund', status: 'FAILURE', amount: 12 }));
      respond({ response: { status: 'SUCCESS', transactionId: 'TX-R2' } });
      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00')).resolves.toEqual({ gatewayRefundReference: 'TX-R2' });
    });

    it.each(['FAILURE', 'PENDING'])('throws when Kashier answers 200 with a %s status', async (status) => {
      respond({ data: [order] });
      respond({ response: { status }, status: 'SUCCESS' });
      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    });

    it('throws without calling refund when the order cannot be found', async () => {
      respond({ data: [] });
      await expect(buildAdapter().refund(ATTEMPT_ID, '12.00')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
