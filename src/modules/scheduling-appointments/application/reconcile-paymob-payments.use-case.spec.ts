import { ReconcilePaymobPaymentsUseCase } from './reconcile-paymob-payments.use-case';

describe('ReconcilePaymobPaymentsUseCase', () => {
  const item = (over: any = {}) => ({
    paymentIntentId: 'pi1',
    payableType: 'WALLET_TOPUP',
    createdAt: new Date(),
    unresolvedAttempts: [{ id: 'att1', gatewayReference: 'att1', gateway: 'paymob' }],
    ...over,
  });
  const event = { gatewayReference: 'att1', gatewayTransactionId: 't1', success: true, amountCents: 1000, currency: 'EGP' };

  function setup(items: any[], inquiry: any, closed: any[] = []) {
    const findStale = { execute: jest.fn((input: any) => Promise.resolve(input.statuses.includes('CREATED') ? items : closed)) };
    const gateway = { queryTransaction: jest.fn().mockImplementation(() => (inquiry instanceof Error ? Promise.reject(inquiry) : Promise.resolve(inquiry))) };
    const processWebhook = { processVerifiedEvent: jest.fn().mockResolvedValue({ handled: true }) };
    const gateways = { get: jest.fn().mockReturnValue(gateway) };
    const uc = new ReconcilePaymobPaymentsUseCase(findStale as any, gateways as any, processWebhook as any);
    return { findStale, gateway, gateways, processWebhook, uc };
  }

  it('queries stale CARD intents and routes PAID through the webhook path', async () => {
    const { uc, findStale, gateway, processWebhook } = setup([item()], { status: 'PAID', event, rawBody: { id: 't1' } });
    const result = await uc.execute();
    expect(findStale.execute).toHaveBeenCalledWith(expect.objectContaining({ payableTypes: ['WALLET_TOPUP', 'APPOINTMENT'], requireInitiatedAttempt: true }));
    expect(gateway.queryTransaction).toHaveBeenCalledWith('att1');
    expect(processWebhook.processVerifiedEvent).toHaveBeenCalledWith('paymob', { id: 't1' }, event);
    expect(result).toEqual({ checked: 1, paid: 1, failed: 0 });
  });

  it('asks Kashier about an attempt that was sent to Kashier (File 12 Part 58)', async () => {
    const unresolvedAttempts = [{ id: 'att1', gatewayReference: 'att1', gateway: 'kashier' }];
    const { uc, gateways, processWebhook } = setup([item({ unresolvedAttempts })], { status: 'PAID', event, rawBody: { orderId: 'k' } });
    await uc.execute();
    expect(gateways.get).toHaveBeenCalledWith('kashier');
    expect(processWebhook.processVerifiedEvent).toHaveBeenCalledWith('kashier', { orderId: 'k' }, event);
  });

  it('routes FAILED through the webhook path as a failure', async () => {
    const failed = { ...event, success: false, failureCode: '5' };
    const { uc, processWebhook } = setup([item()], { status: 'FAILED', event: failed });
    expect(await uc.execute()).toEqual({ checked: 1, paid: 0, failed: 1 });
    expect(processWebhook.processVerifiedEvent).toHaveBeenCalledWith('paymob', {}, failed);
  });

  it.each(['PENDING', 'NOT_FOUND'])('does nothing for %s', async (status) => {
    const { uc, processWebhook } = setup([item()], { status });
    await uc.execute();
    expect(processWebhook.processVerifiedEvent).not.toHaveBeenCalled();
  });

  it('skips intents without an INITIATED attempt without calling the gateway', async () => {
    const { uc, gateway } = setup([], null);
    expect(await uc.reconcileOne(item({ unresolvedAttempts: [] }))).toBe('SKIPPED');
    expect(gateway.queryTransaction).not.toHaveBeenCalled();
  });

  it('also finds money taken on an appointment payment the expiry sweep already cancelled (File 12 Part 60)', async () => {
    const cancelled = item({ paymentIntentId: 'pi9', payableType: 'APPOINTMENT' });
    const { uc, findStale, processWebhook } = setup([], { status: 'PAID', event }, [cancelled]);
    expect(await uc.execute()).toEqual({ checked: 1, paid: 1, failed: 0 });
    expect(findStale.execute).toHaveBeenCalledWith(expect.objectContaining({ payableTypes: ['APPOINTMENT'], statuses: ['CANCELLED', 'CAPTURED', 'REFUNDED'] }));
    expect(processWebhook.processVerifiedEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['2026-12-25T10:20:00Z', '2026-12-25T08:20:00.000Z'],
    ['2026-12-25T10:00:00Z', '2026-12-23T10:00:00.000Z'],
  ])('at %s looks for closed payments back to %s', async (now, newerThan) => {
    const { uc, findStale } = setup([], null);
    await uc.execute(new Date(now));
    expect(findStale.execute.mock.calls[1][0].newerThan.toISOString()).toBe(newerThan);
  });

  it('checks every unresolved attempt, so an earlier paid one is not missed behind a retry', async () => {
    const { uc, gateway, processWebhook } = setup([], null);
    gateway.queryTransaction.mockImplementation((ref: string) => Promise.resolve(ref === 'old' ? { status: 'PAID', event } : { status: 'NOT_FOUND' }));
    const unresolvedAttempts = ['new', 'old'].map((id) => ({ id, gatewayReference: id, gateway: 'kashier' as const }));
    expect(await uc.reconcileAttempts('pi1', unresolvedAttempts)).toBe('PAID');
    expect(processWebhook.processVerifiedEvent).toHaveBeenCalledTimes(1);
  });

  it('reports ERROR, never "unpaid", when one attempt could not be checked', async () => {
    const { uc, gateway } = setup([], null);
    jest.spyOn((uc as any).logger, 'warn').mockImplementation();
    gateway.queryTransaction.mockImplementation((ref: string) => (ref === 'old' ? Promise.reject(new Error('timeout')) : Promise.resolve({ status: 'NOT_FOUND' })));
    const unresolvedAttempts = ['new', 'old'].map((id) => ({ id, gatewayReference: id, gateway: 'kashier' as const }));
    expect(await uc.reconcileAttempts('pi1', unresolvedAttempts)).toBe('ERROR');
  });

  it('stops the run when the gateway keeps failing', async () => {
    const { uc, gateway } = setup(Array.from({ length: 20 }, () => item()), new Error('down'));
    jest.spyOn((uc as any).logger, 'warn').mockImplementation();
    jest.spyOn((uc as any).logger, 'error').mockImplementation();
    expect((await uc.execute()).checked).toBe(5);
    expect(gateway.queryTransaction).toHaveBeenCalledTimes(5);
  });

  it('swallows gateway errors per item and keeps going', async () => {
    const { uc, processWebhook } = setup([item(), item({ paymentIntentId: 'pi2' })], new Error('boom'));
    jest.spyOn((uc as any).logger, 'warn').mockImplementation();
    expect(await uc.execute()).toEqual({ checked: 2, paid: 0, failed: 0 });
    expect(processWebhook.processVerifiedEvent).not.toHaveBeenCalled();
  });
});
