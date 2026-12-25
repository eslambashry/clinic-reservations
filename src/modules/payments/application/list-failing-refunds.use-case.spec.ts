import { Prisma } from '@prisma/client';
import { OnlinePaymentGateways } from './online-payment-gateways';
import { ListFailingRefundsUseCase } from './list-failing-refunds.use-case';

const NOW = new Date('2026-12-23T12:00:00Z');

function row(overrides: Record<string, unknown> = {}, intent: Record<string, unknown> = {}) {
  return {
    id: 'refund-1',
    amount: new Prisma.Decimal('12'),
    reason: 'DOCTOR_CANCELLED',
    attempts: 1,
    last_error: 'Gateway timeout',
    next_attempt_at: new Date('2026-12-23T12:05:00Z'),
    created_at: new Date('2026-12-23T11:00:00Z'),
    payment_intent: {
      id: 'intent-1',
      currency: 'EGP',
      method: 'CARD',
      payer: { id: 'patient-1', first_name: 'Test', last_name: null, phone: '+201000000000' },
      payment_attempts: [
        { id: 'attempt-2', gateway_reference: 'ref-2', gateway_transaction_id: null, metadata: null },
        { id: 'attempt-1', gateway_reference: 'ref-1', gateway_transaction_id: 'txn-1', metadata: null },
      ],
      ...intent,
    },
    ...overrides,
  };
}

function setup(rows: unknown[], totalCount = rows.length) {
  const refunds = { listFailing: jest.fn().mockResolvedValue(rows), countFailing: jest.fn().mockResolvedValue(totalCount) };
  const gateways = new OnlinePaymentGateways({} as any, {} as any, {} as any);
  return { refunds, useCase: new ListFailingRefundsUseCase({} as any, refunds as any, gateways) };
}

describe('ListFailingRefundsUseCase', () => {
  it('returns the paid transaction, the error and the patient, with money as a 2-decimal string', async () => {
    const { refunds, useCase } = setup([row()], 7);
    await expect(useCase.execute(1, NOW)).resolves.toEqual({
      totalCount: 7,
      items: [
        {
          id: 'refund-1',
          paymentIntentId: 'intent-1',
          amount: '12.00',
          currency: 'EGP',
          method: 'CARD',
          gateway: 'paymob',
          reason: 'DOCTOR_CANCELLED',
          attempts: 1,
          needsManualRefund: false,
          lastError: 'Gateway timeout',
          nextAttemptAt: '2026-12-23T12:05:00.000Z',
          requestedAt: '2026-12-23T11:00:00.000Z',
          gatewayTransactionId: 'txn-1',
          gatewayReference: 'ref-1',
          patient: { id: 'patient-1', name: 'Test', phone: '+201000000000' },
        },
      ],
    });
    expect(refunds.listFailing).toHaveBeenCalledWith({}, { staleBefore: new Date('2026-12-23T11:50:00Z'), limit: 1 });
  });

  it.each([
    [4, false],
    [5, true],
  ])('after %i tries needsManualRefund is %s', async (attempts, expected) => {
    const { items } = await setup([row({ attempts })]).useCase.execute(10, NOW);
    expect(items[0].needsManualRefund).toBe(expected);
  });

  it('falls back to the newest attempt when no transaction id was recorded', async () => {
    const attempts = [{ id: 'attempt-9', gateway_reference: null, gateway_transaction_id: null, metadata: null }];
    const { items } = await setup([row({ next_attempt_at: null }, { payment_attempts: attempts })]).useCase.execute(10, NOW);
    expect(items[0]).toMatchObject({ gatewayTransactionId: null, gatewayReference: 'attempt-9', nextAttemptAt: null });
  });

  it('names Kashier for a payment that was made there', async () => {
    const attempts = [{ id: 'a', gateway_reference: 'ref-1', gateway_transaction_id: 'TX-1', metadata: { gateway: 'kashier' } }];
    const { items } = await setup([row({}, { payment_attempts: attempts })]).useCase.execute(10, NOW);
    expect(items[0]).toMatchObject({ gateway: 'kashier', gatewayTransactionId: 'TX-1' });
  });

  it('shows the Fawry number for Fawry payments and never our own id', async () => {
    const attempt = { id: 'a', gateway_reference: 'ours', gateway_transaction_id: null, metadata: { referenceCode: '998877' } };
    const fawry = await setup([row({}, { method: 'FAWRY', payment_attempts: [attempt] })]).useCase.execute(10, NOW);
    expect(fawry.items[0]).toMatchObject({ gateway: 'fawry', gatewayReference: '998877' });
    const none = await setup([row({}, { method: 'FAWRY', payment_attempts: [] })]).useCase.execute(10, NOW);
    expect(none.items[0].gatewayReference).toBeNull();
  });
});
