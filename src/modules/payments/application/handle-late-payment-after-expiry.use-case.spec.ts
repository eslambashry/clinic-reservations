import { Prisma } from '@prisma/client';
import { HandleLatePaymentAfterExpiryUseCase } from './handle-late-payment-after-expiry.use-case';

describe('HandleLatePaymentAfterExpiryUseCase', () => {
  const tx = {} as any;
  const input = { paymentIntentId: 'intent-1', paidAttempt: { id: 'attempt-1', gatewayTransactionId: '999' } };
  const intent = { id: 'intent-1', version: 1, method: 'CARD', payer_user_id: 'patient-1', currency: 'EGP', amount: new Prisma.Decimal('12') };

  function setup(status: string, captured = true) {
    const paymentIntents = { findById: jest.fn().mockResolvedValue({ ...intent, status }), markCapturedLate: jest.fn().mockResolvedValue(captured) };
    const paymentAttempts = { markSucceeded: jest.fn() };
    const requestRefund = { execute: jest.fn().mockResolvedValue({ refundAmount: '12.00' }) };
    const outbox = { emit: jest.fn() };
    const useCase = new HandleLatePaymentAfterExpiryUseCase(paymentIntents as any, paymentAttempts as any, requestRefund as any, outbox as any);
    return { paymentIntents, paymentAttempts, requestRefund, outbox, useCase };
  }

  it.each(['CREATED', 'CANCELLED'])('records the money, requests a refund and tells the patient when the intent is %s', async (status) => {
    const { paymentIntents, paymentAttempts, requestRefund, outbox, useCase } = setup(status);

    await useCase.execute(tx, input);

    expect(paymentIntents.markCapturedLate).toHaveBeenCalledWith(tx, 'intent-1', 1);
    expect(paymentAttempts.markSucceeded).toHaveBeenCalledWith(tx, 'attempt-1', '999');
    expect(requestRefund.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', reason: 'HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED' });
    expect(outbox.emit).toHaveBeenCalledWith(tx, 'PaymentAutoRefunded', expect.objectContaining({ payerUserId: 'patient-1', amount: '12.00' }));
  });

  it.each(['CAPTURED', 'REFUNDED'])('does nothing for a repeated delivery on a %s intent', async (status) => {
    const { paymentIntents, requestRefund, useCase } = setup(status);

    await useCase.execute(tx, input);

    expect(paymentIntents.markCapturedLate).not.toHaveBeenCalled();
    expect(requestRefund.execute).not.toHaveBeenCalled();
  });

  it('rolls back when it loses the race to capture, so the money is not recorded as handled', async () => {
    const { paymentAttempts, requestRefund, outbox, useCase } = setup('CANCELLED', false);

    await expect(useCase.execute(tx, input)).rejects.toMatchObject({ code: 'PAYMENT_INTENT_STATE_CHANGED' });

    expect(paymentAttempts.markSucceeded).not.toHaveBeenCalled();
    expect(requestRefund.execute).not.toHaveBeenCalled();
    expect(outbox.emit).not.toHaveBeenCalled();
  });
});
