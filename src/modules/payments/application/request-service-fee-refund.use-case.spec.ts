import { Prisma } from '@prisma/client';
import { RequestServiceFeeRefundUseCase } from './request-service-fee-refund.use-case';

describe('RequestServiceFeeRefundUseCase', () => {
  const tx = {} as any;
  const input = { paymentIntentId: 'intent-1', reason: 'DOCTOR_CANCELLED' as const };
  const intent = { id: 'intent-1', version: 3, status: 'CAPTURED', method: 'CARD', amount: new Prisma.Decimal('12.5') };

  function setup(overrides: Record<string, unknown> | null = {}) {
    const paymentIntents = {
      findById: jest.fn().mockResolvedValue(overrides === null ? null : { ...intent, ...overrides }),
      lockForRefund: jest.fn().mockResolvedValue(true),
    };
    const refunds = { findOpenByPaymentIntentId: jest.fn().mockResolvedValue(null), create: jest.fn() };
    const balanceRefund = { execute: jest.fn().mockResolvedValue({ refundAmount: '12.50', feeApplied: '0.00' }) };
    const useCase = new RequestServiceFeeRefundUseCase(paymentIntents as any, refunds as any, balanceRefund as any);
    return { paymentIntents, refunds, balanceRefund, useCase };
  }

  it.each(['CARD', 'MOBILE_WALLET', 'FAWRY'])('records one REQUESTED refund of the whole fee for %s', async (method) => {
    const { paymentIntents, refunds, balanceRefund, useCase } = setup({ method });

    await expect(useCase.execute(tx, input)).resolves.toEqual({ refundAmount: '12.50' });

    expect(paymentIntents.lockForRefund).toHaveBeenCalledWith(tx, 'intent-1', 3);
    expect(refunds.create).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', amount: '12.50', reason: 'DOCTOR_CANCELLED', status: 'REQUESTED' });
    expect(balanceRefund.execute).not.toHaveBeenCalled();
  });

  it('never records a second refund for the same payment', async () => {
    const { refunds, useCase } = setup();
    refunds.findOpenByPaymentIntentId.mockResolvedValue({ id: 'refund-1' });

    await expect(useCase.execute(tx, input)).resolves.toEqual({ refundAmount: '12.50' });
    expect(refunds.create).not.toHaveBeenCalled();
  });

  it('409s, so the caller rolls back, when another writer moved the intent', async () => {
    const { paymentIntents, refunds, useCase } = setup();
    paymentIntents.lockForRefund.mockResolvedValue(false);

    await expect(useCase.execute(tx, input)).rejects.toMatchObject({ code: 'PAYMENT_INTENT_STATE_CHANGED', httpStatus: 409 });
    expect(refunds.create).not.toHaveBeenCalled();
  });

  it('returns money paid from the old in-app balance to that balance', async () => {
    const { refunds, balanceRefund, useCase } = setup({ method: 'INTERNAL_WALLET' });

    await expect(useCase.execute(tx, input)).resolves.toEqual({ refundAmount: '12.50' });
    expect(balanceRefund.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', feePercent: 0 });
    expect(refunds.create).not.toHaveBeenCalled();
  });

  it.each([{ method: 'PAY_AT_CLINIC' }, { status: 'CREATED' }, { status: 'REFUNDED' }])('refunds nothing for %o', async (overrides) => {
    const { refunds, useCase } = setup(overrides);

    await expect(useCase.execute(tx, input)).resolves.toEqual({ refundAmount: '0.00' });
    expect(refunds.create).not.toHaveBeenCalled();
  });

  it('404s for an unknown intent', async () => {
    await expect(setup(null).useCase.execute(tx, input)).rejects.toMatchObject({ httpStatus: 404 });
  });
});
