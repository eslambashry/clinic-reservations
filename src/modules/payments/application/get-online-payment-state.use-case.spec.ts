import { GetOnlinePaymentStateUseCase } from './get-online-payment-state.use-case';

describe('GetOnlinePaymentStateUseCase', () => {
  const db = {} as any;
  const attempts = [
    { id: 'a3', status: 'FAILED', gateway_reference: 'a3', metadata: { gateway: 'kashier' } },
    { id: 'a2', status: 'INITIATED', gateway_reference: 'a2', metadata: { gateway: 'kashier' } },
    { id: 'a1', status: 'INITIATED', gateway_reference: null, metadata: null },
  ];
  function setup(intent: any) {
    const gateways = { forAttempt: jest.fn((metadata: any) => metadata?.gateway ?? 'paymob') };
    return new GetOnlinePaymentStateUseCase(
      { findById: jest.fn().mockResolvedValue(intent) } as any,
      { listByPaymentIntentId: jest.fn().mockResolvedValue(attempts) } as any,
      gateways as any,
    );
  }

  it('reports the latest attempt and every unresolved one with its own gateway', async () => {
    await expect(setup({ id: 'i', payable_id: 'appt', status: 'CREATED', method: 'CARD' }).execute(db, 'i')).resolves.toEqual({
      paymentIntentId: 'i',
      payableId: 'appt',
      intentStatus: 'CREATED',
      latestAttemptStatus: 'FAILED',
      unresolvedAttempts: [
        { id: 'a2', gatewayReference: 'a2', gateway: 'kashier' },
        { id: 'a1', gatewayReference: null, gateway: 'paymob' },
      ],
    });
  });

  it('never routes a Fawry attempt to the hosted-page gateways, and answers null for an unknown intent', async () => {
    await expect(setup({ id: 'i', payable_id: 'appt', status: 'CREATED', method: 'FAWRY' }).execute(db, 'i')).resolves.toMatchObject({ unresolvedAttempts: [] });
    await expect(setup(null).execute(db, 'i')).resolves.toBeNull();
  });
});
