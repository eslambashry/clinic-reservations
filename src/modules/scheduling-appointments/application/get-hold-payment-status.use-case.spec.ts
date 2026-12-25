import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { GetHoldPaymentStatusUseCase } from './get-hold-payment-status.use-case';

describe('GetHoldPaymentStatusUseCase', () => {
  const actor = { sub: 'patient-1' } as any;
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 1_000);
  const activeHold = { id: 'hold-1', patient_id: 'patient-1', status: 'ACTIVE', expires_at: future, payment_intent_id: 'intent-1' };
  const payment = { paymentIntentId: 'intent-1', payableId: 'appointment-1', intentStatus: 'CREATED', latestAttemptStatus: 'INITIATED', unresolvedAttempts: [] as unknown[] };

  function setup(hold: any = activeHold, state: any = payment) {
    const holds = { findById: jest.fn().mockResolvedValue(hold) };
    const paymentState = { execute: jest.fn().mockResolvedValue(state) };
    const reconcile = { reconcileAttempts: jest.fn().mockResolvedValue('NOT_FOUND') };
    const useCase = new GetHoldPaymentStatusUseCase({} as any, holds as any, paymentState as any, reconcile as any);
    return { holds, paymentState, reconcile, useCase };
  }

  it.each([
    ['PENDING', {}, {}],
    ['FAILED', {}, { latestAttemptStatus: 'FAILED' }],
    ['CONFIRMED', { status: 'CONVERTED', expires_at: past }, { intentStatus: 'CAPTURED', latestAttemptStatus: 'SUCCEEDED' }],
    // A confirmed booking the doctor cancelled later is still not a failed payment.
    ['CONFIRMED', { status: 'CONVERTED', expires_at: past }, { intentStatus: 'REFUNDED' }],
    ['EXPIRED', { status: 'EXPIRED', expires_at: past }, { intentStatus: 'CANCELLED' }],
    // The sweep runs once a minute, so an elapsed hold can still be ACTIVE. Never offer a retry on it.
    ['EXPIRED', { expires_at: past }, { latestAttemptStatus: 'FAILED' }],
    ['REFUND_PENDING', { status: 'EXPIRED', expires_at: past }, { intentStatus: 'CAPTURED' }],
    ['REFUNDED', { status: 'EXPIRED', expires_at: past }, { intentStatus: 'REFUNDED' }],
  ])('answers %s for hold %j and payment %j', async (status, hold, state) => {
    const { useCase } = setup({ ...activeHold, ...hold }, { ...payment, ...state });

    await expect(useCase.execute('hold-1', actor)).resolves.toMatchObject({ status, paymentIntentId: 'intent-1', appointmentId: 'appointment-1' });
  });

  it.each([
    ['is missing', null],
    ["is another patient's", { ...activeHold, patient_id: 'patient-2' }],
    ['has no payment yet', { ...activeHold, payment_intent_id: null }],
  ])('404s, on both routes, when the hold %s', async (_label, hold) => {
    const { reconcile, useCase } = setup(hold);

    await expect(useCase.execute('hold-1', actor)).rejects.toBeInstanceOf(NotFoundError);
    await expect(useCase.check('hold-1', actor)).rejects.toBeInstanceOf(NotFoundError);
    expect(reconcile.reconcileAttempts).not.toHaveBeenCalled();
  });

  it('check asks the gateway about unresolved attempts, then answers from the updated rows', async () => {
    const unresolved = [{ id: 'attempt-1' }];
    const { holds, paymentState, reconcile, useCase } = setup(activeHold, { ...payment, unresolvedAttempts: unresolved });
    reconcile.reconcileAttempts.mockImplementation(async () => {
      holds.findById.mockResolvedValue({ ...activeHold, status: 'CONVERTED' });
      paymentState.execute.mockResolvedValue({ ...payment, intentStatus: 'CAPTURED' });
      return 'PAID';
    });

    await expect(useCase.check('hold-1', actor)).resolves.toMatchObject({ status: 'CONFIRMED' });
    expect(reconcile.reconcileAttempts).toHaveBeenCalledWith('intent-1', unresolved);
  });

  it('check skips the gateway once every attempt has an outcome', async () => {
    const { reconcile, useCase } = setup(activeHold, { ...payment, latestAttemptStatus: 'FAILED' });

    await expect(useCase.check('hold-1', actor)).resolves.toMatchObject({ status: 'FAILED' });
    expect(reconcile.reconcileAttempts).not.toHaveBeenCalled();
  });
});
