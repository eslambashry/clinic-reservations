import { Logger } from '@nestjs/common';
import { PaymobPaymentGatewayAdapter } from './paymob-payment-gateway.adapter';

describe('PaymobPaymentGatewayAdapter.refund', () => {
  const adapter = new PaymobPaymentGatewayAdapter({ get: () => ({ apiKey: 'k' }) } as any);
  const paid = { id: 77, success: true, pending: false, is_voided: false, is_refunded: false, refunded_amount_cents: 0 };

  function mockFetch(...responses: Array<{ status?: number; body?: unknown }>) {
    const queue = [{ body: { token: 'auth' } }, ...responses] as Array<{ status?: number; body?: unknown }>;
    const fetchMock = jest.fn((_url: string, _init: RequestInit) => {
      const { status = 200, body } = queue.shift()!;
      return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') });
    });
    (global as any).fetch = fetchMock;
    return fetchMock;
  }
  const refundCalls = (fetchMock: jest.Mock) => fetchMock.mock.calls.filter(([url]) => String(url).includes('void_refund'));

  beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('reads the recorded transaction, then refunds it in minor units', async () => {
    const fetchMock = mockFetch({ body: paid }, { body: { id: 88, success: true } });

    await expect(adapter.refund('attempt-1', '12.00', '77')).resolves.toEqual({ gatewayRefundReference: '88' });

    expect(fetchMock.mock.calls[1][0]).toContain('/api/acceptance/transactions/77');
    expect(JSON.parse(refundCalls(fetchMock)[0][1].body)).toEqual({ transaction_id: '77', amount_cents: 1200, auth_token: 'auth' });
  });

  it('resolves the transaction from our merchant reference when its id was not recorded', async () => {
    const fetchMock = mockFetch({ body: paid }, { body: { id: 88, success: true } });

    await adapter.refund('attempt-1', '12.00');

    expect(fetchMock.mock.calls[1][0]).toContain('transaction_inquiry');
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toMatchObject({ merchant_order_id: 'attempt-1' });
    expect(JSON.parse(refundCalls(fetchMock)[0][1].body).transaction_id).toBe('77');
  });

  it.each([
    ['refunded in full', { refunded_amount_cents: 1200, is_refunded: true }],
    ['refunded, amount not reported', { refunded_amount_cents: null, is_refunded: true }],
    ['voided', { is_voided: true }],
    ['answered by the refund transaction itself', { is_refund: true }],
  ])('never refunds twice: %s', async (_label, state) => {
    const fetchMock = mockFetch({ body: { ...paid, ...state } });

    await expect(adapter.refund('attempt-1', '12.00', '77')).resolves.toEqual({ gatewayRefundReference: '77' });
    expect(refundCalls(fetchMock)).toHaveLength(0);
  });

  it.each([
    ['no transaction', { status: 404 }],
    ['a failed payment', { body: { ...paid, success: false } }],
    ['a payment still pending', { body: { ...paid, pending: true } }],
  ])('refuses to refund %s', async (_label, response) => {
    const fetchMock = mockFetch(response);

    await expect(adapter.refund('attempt-1', '12.00', '77')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    expect(refundCalls(fetchMock)).toHaveLength(0);
  });

  it.each([{ id: 88, success: false }, { id: 88, success: true, pending: true }, {}])('does not report success for the answer %o', async (body) => {
    mockFetch({ body: paid }, { body });
    await expect(adapter.refund('attempt-1', '12.00', '77')).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
  });
});
