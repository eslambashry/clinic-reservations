import { InitiateOnlinePaymentUseCase } from './initiate-online-payment.use-case';

function buildTx() {
  return {} as any;
}

describe('InitiateOnlinePaymentUseCase', () => {
  const customer = { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', phone: '+201000000000' };
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const baseInput = {
    payerUserId: 'patient-1',
    payableType: 'APPOINTMENT' as const,
    payableId: 'appointment-1',
    amount: '200.00',
    currency: 'EGP',
    idempotencyKey: 'hold:hold-1',
    customer,
    expiresAt,
  };
  const intent = { id: 'intent-1', version: 1, status: 'CREATED', payable_id: 'appointment-1' };

  function setup(active: 'paymob' | 'kashier' = 'paymob') {
    const tx = buildTx();
    const paymentIntents = { create: jest.fn(), findById: jest.fn(), updateMethod: jest.fn() };
    // The DB assigns `fawry_merchant_ref_num` from a sequence on insert.
    const paymentAttempts = { create: jest.fn().mockResolvedValue({ fawry_merchant_ref_num: BigInt(4242) }), updateStatus: jest.fn() };
    const gateway = { initiateCardPayment: jest.fn(), initiateMobileWalletPayment: jest.fn() };
    const fawryGateway = { initiatePayment: jest.fn(), initiateMobileWalletPayment: jest.fn() };
    const kashier = { initiateCardPayment: jest.fn(), initiateMobileWalletPayment: jest.fn() };
    const gateways = { active, get: jest.fn((provider: string) => (provider === 'kashier' ? kashier : gateway)) };
    const useCase = new InitiateOnlinePaymentUseCase(paymentIntents as any, paymentAttempts as any, gateways as any, fawryGateway as any);
    return { tx, paymentIntents, paymentAttempts, gateway, kashier, gateways, fawryGateway, useCase };
  }

  it('creates a new CARD PaymentIntent + PaymentAttempt and returns the gateway iframe URL', async () => {
    const { tx, paymentIntents, paymentAttempts, gateway, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);
    gateway.initiateCardPayment.mockResolvedValue({ gatewayReference: 'attempt-x', redirectUrl: 'https://accept.paymob.com/iframe/x' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'CARD' });
    const result = await useCase.callGateway(prepared);

    expect(paymentIntents.create).toHaveBeenCalledWith(tx, expect.objectContaining({ method: 'CARD', idempotencyKey: 'hold:hold-1' }));
    expect(paymentAttempts.create).toHaveBeenCalledWith(tx, expect.objectContaining({ paymentIntentId: 'intent-1' }));
    expect(prepared).toMatchObject({ paymentIntentId: 'intent-1', payableId: 'appointment-1', method: 'CARD' });
    expect(result).toMatchObject({ redirectUrl: 'https://accept.paymob.com/iframe/x' });
  });

  it('sends Paymob (CARD, MOBILE_WALLET) the attempt UUID, but Fawry the numeric fawry_merchant_ref_num (File 12 Parts 55/57)', async () => {
    const { tx, paymentIntents, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);

    const card = await useCase.prepare(tx, { ...baseInput, method: 'CARD' });
    const fawry = await useCase.prepare(tx, { ...baseInput, method: 'FAWRY' });
    const wallet = await useCase.prepare(tx, { ...baseInput, method: 'MOBILE_WALLET', walletMobileNumber: '01012345678' });

    expect(card.gatewayInput.merchantReference).toBe(card.paymentAttemptId);
    expect(fawry.gatewayInput.merchantReference).toBe('4242');
    expect(wallet.gatewayInput.merchantReference).toBe(wallet.paymentAttemptId);
  });

  it('returns a Fawry reference code (no redirectUrl) for method=FAWRY, via the Fawry gateway (never Paymob)', async () => {
    const { tx, paymentIntents, gateway, fawryGateway, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);
    fawryGateway.initiatePayment.mockResolvedValue({ gatewayReference: 'attempt-x', referenceCode: '123456789' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'FAWRY' });
    const result = await useCase.callGateway(prepared);

    expect(result).toMatchObject({ referenceCode: '123456789' });
    expect(result.redirectUrl).toBeUndefined();
    expect(gateway.initiateCardPayment).not.toHaveBeenCalled();
  });

  it('passes the caller-computed expiresAt through to the Fawry gateway unchanged — never recalculated here (File 12 Part 51)', async () => {
    const { tx, paymentIntents, fawryGateway, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);
    fawryGateway.initiatePayment.mockResolvedValue({ gatewayReference: 'attempt-x', referenceCode: '123456789' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'FAWRY' });
    await useCase.callGateway(prepared);

    expect(fawryGateway.initiatePayment).toHaveBeenCalledWith(expect.objectContaining({ expiresAt }));
  });

  it('rejects mobile wallet without walletMobileNumber, before calling any gateway', async () => {
    const { tx, paymentIntents, gateway, fawryGateway, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'MOBILE_WALLET' });

    await expect(useCase.callGateway(prepared)).rejects.toMatchObject({ code: 'WALLET_INFO_REQUIRED' });
    expect(gateway.initiateMobileWalletPayment).not.toHaveBeenCalled();
    expect(fawryGateway.initiateMobileWalletPayment).not.toHaveBeenCalled();
  });

  it('routes MOBILE_WALLET to Paymob (never Fawry) with the attempt UUID and returns Paymob\'s redirectUrl (File 12 Part 57)', async () => {
    const { tx, gateway, fawryGateway, paymentIntents, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);
    gateway.initiateMobileWalletPayment.mockResolvedValue({ gatewayReference: 'attempt-w', redirectUrl: 'https://accept.paymob.com/wallet/w' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'MOBILE_WALLET', walletMobileNumber: '01012345678' });
    const result = await useCase.callGateway(prepared);

    expect(gateway.initiateMobileWalletPayment).toHaveBeenCalledWith(
      expect.objectContaining({ merchantReference: prepared.paymentAttemptId, walletMobileNumber: '01012345678', expiresAt }),
    );
    expect(fawryGateway.initiateMobileWalletPayment).not.toHaveBeenCalled();
    expect(gateway.initiateCardPayment).not.toHaveBeenCalled();
    expect(result).toEqual({
      metadata: { gateway: 'paymob', gatewayReference: 'attempt-w', redirectUrl: 'https://accept.paymob.com/wallet/w' },
      redirectUrl: 'https://accept.paymob.com/wallet/w',
    });
  });

  it('sends a payment to Kashier when it is active, stamps the attempt, and keeps the session secret out of the database (File 12 Part 58)', async () => {
    const { tx, paymentIntents, paymentAttempts, gateway, kashier, useCase } = setup('kashier');
    paymentIntents.create.mockResolvedValue(intent);
    const redirectUrl = 'https://payments.kashier.io/sessions/s-1#kcs_test_secret';
    kashier.initiateCardPayment.mockResolvedValue({ gatewayReference: 'attempt-k', gatewaySessionId: 's-1', redirectUrl });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'CARD' });
    const result = await useCase.callGateway(prepared);

    expect(paymentAttempts.create).toHaveBeenCalledWith(tx, expect.objectContaining({ metadata: { gateway: 'kashier' } }));
    expect(gateway.initiateCardPayment).not.toHaveBeenCalled();
    expect(result).toEqual({ metadata: { gateway: 'kashier', gatewayReference: 'attempt-k', gatewaySessionId: 's-1' }, redirectUrl });
  });

  it('stays with the gateway it was stamped with if the active one changes before the call', async () => {
    const { tx, paymentIntents, gateway, kashier, gateways, useCase } = setup('kashier');
    paymentIntents.create.mockResolvedValue(intent);
    kashier.initiateCardPayment.mockResolvedValue({ gatewayReference: 'a', redirectUrl: 'https://payments.kashier.io/x' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'CARD' });
    gateways.active = 'paymob';
    await useCase.callGateway(prepared);

    expect(kashier.initiateCardPayment).toHaveBeenCalled();
    expect(gateway.initiateCardPayment).not.toHaveBeenCalled();
  });

  it('marks the attempt FAILED (not the intent) when the gateway call throws — the intent stays retryable', async () => {
    const { tx, paymentIntents, paymentAttempts, gateway, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);
    gateway.initiateCardPayment.mockRejectedValue(new Error('gateway timeout'));

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'CARD' });
    await expect(useCase.callGateway(prepared)).rejects.toThrow('gateway timeout');
    await useCase.completeFailure(tx, prepared.paymentAttemptId);

    expect(paymentAttempts.updateStatus).toHaveBeenCalledWith(tx, prepared.paymentAttemptId, 'FAILED', { failureCode: 'GATEWAY_INITIATE_FAILED' });
  });

  it('retries against the same still-CREATED intent instead of creating a duplicate one', async () => {
    const { tx, paymentIntents, gateway, useCase } = setup();
    paymentIntents.findById.mockResolvedValue(intent);
    gateway.initiateCardPayment.mockResolvedValue({ gatewayReference: 'attempt-y', redirectUrl: 'https://accept.paymob.com/iframe/y' });

    const prepared = await useCase.prepare(tx, { ...baseInput, method: 'CARD', existingPaymentIntentId: 'intent-1' });

    expect(paymentIntents.create).not.toHaveBeenCalled();
    expect(prepared.paymentIntentId).toBe('intent-1');
  });

  it.each([
    ['CARD', 0],
    ['MOBILE_WALLET', 1],
  ] as const)('keeps the intent method in step with a %s retry of a card payment', async (method, updates) => {
    const { tx, paymentIntents, useCase } = setup();
    paymentIntents.findById.mockResolvedValue({ ...intent, method: 'CARD' });

    await useCase.prepare(tx, { ...baseInput, method, existingPaymentIntentId: 'intent-1' });

    expect(paymentIntents.updateMethod).toHaveBeenCalledTimes(updates);
    if (updates) expect(paymentIntents.updateMethod).toHaveBeenCalledWith(tx, 'intent-1', method);
  });

  it('stores full_amount on a new intent and sends the (partial) amount to the gateway', async () => {
    const { tx, paymentIntents, useCase } = setup();
    paymentIntents.create.mockResolvedValue(intent);

    const prepared = await useCase.prepare(tx, { ...baseInput, amount: '50.00', fullAmount: '300.00', method: 'CARD' });

    expect(paymentIntents.create).toHaveBeenCalledWith(tx, expect.objectContaining({ amount: '50.00', fullAmount: '300.00' }));
    expect(prepared.gatewayInput.amount).toBe('50.00');
  });

  it('on retry, the stored intent amount wins over whatever amount is sent the second time', async () => {
    const { tx, paymentIntents, useCase } = setup();
    paymentIntents.findById.mockResolvedValue({ ...intent, amount: { toFixed: () => '50.00' } });

    const prepared = await useCase.prepare(tx, { ...baseInput, amount: '300.00', method: 'CARD', existingPaymentIntentId: 'intent-1' });

    expect(prepared.gatewayInput.amount).toBe('50.00');
  });

  it('rejects a retry against an intent that is no longer CREATED (already captured/cancelled)', async () => {
    const { tx, paymentIntents, useCase } = setup();
    paymentIntents.findById.mockResolvedValue({ ...intent, status: 'CAPTURED' });

    await expect(useCase.prepare(tx, { ...baseInput, method: 'CARD', existingPaymentIntentId: 'intent-1' })).rejects.toMatchObject({
      code: 'PAYMENT_INTENT_NOT_RETRYABLE',
    });
  });
});
