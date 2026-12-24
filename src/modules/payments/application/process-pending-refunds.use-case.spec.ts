import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ExternalProviderError } from '../../../shared/core/errors/domain-errors';
import { OnlinePaymentGateways } from './online-payment-gateways';
import { ProcessPendingRefundsUseCase } from './process-pending-refunds.use-case';

describe('ProcessPendingRefundsUseCase', () => {
  const now = new Date('2026-12-23T10:00:00Z');
  const refund = { id: 'refund-1', payment_intent_id: 'intent-1', amount: new Prisma.Decimal('12'), reason: 'DOCTOR_CANCELLED', version: 1, attempts: 0 };
  const intent = { id: 'intent-1', version: 5, method: 'CARD', payer_user_id: 'patient-1', currency: 'EGP' };
  const attempt = { id: 'attempt-1', gateway_reference: 'attempt-1', gateway_transaction_id: '999' as string | null, metadata: null as unknown };

  function setup() {
    const tx = { tx: true };
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const refunds = {
      findDue: jest.fn().mockResolvedValue([refund]),
      claim: jest.fn().mockResolvedValue(true),
      markCompleted: jest.fn().mockResolvedValue(true),
      releaseForRetry: jest.fn(),
    };
    const paymentIntents = { findById: jest.fn().mockResolvedValue(intent), markRefunded: jest.fn().mockResolvedValue(true) };
    const paymentAttempts = { listByPaymentIntentId: jest.fn().mockResolvedValue([attempt]) };
    const gateway = { refund: jest.fn().mockResolvedValue({ gatewayRefundReference: 'r-1' }), queryTransaction: jest.fn() };
    const kashier = { refund: jest.fn().mockResolvedValue({ gatewayRefundReference: 'k-1' }), queryTransaction: jest.fn() };
    // New payments go to Kashier here, so a refund that followed the active gateway would show up as a failure.
    const gateways = new OnlinePaymentGateways(gateway as any, kashier as any, { get: () => ({ provider: 'kashier' }) } as any);
    const fawry = { refund: jest.fn().mockResolvedValue({}) };
    const outbox = { emit: jest.fn() };
    const useCase = new ProcessPendingRefundsUseCase(
      prisma as any, refunds as any, paymentIntents as any, paymentAttempts as any, gateways, fawry as any, outbox as any,
    );
    return { tx, prisma, refunds, paymentIntents, paymentAttempts, gateway, kashier, fawry, outbox, useCase };
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('refunds the recorded transaction, then closes the refund and the intent and tells the patient', async () => {
    const { tx, prisma, refunds, paymentIntents, gateway, outbox, useCase } = setup();

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 1, retrying: 0 });

    expect(refunds.claim).toHaveBeenCalledWith(prisma, 'refund-1', 1);
    expect(gateway.refund).toHaveBeenCalledWith('attempt-1', '12.00', '999');
    expect(gateway.queryTransaction).not.toHaveBeenCalled();
    expect(refunds.markCompleted).toHaveBeenCalledWith(tx, 'refund-1', 2, { gatewayRefundReference: 'r-1', completedAt: now });
    expect(paymentIntents.markRefunded).toHaveBeenCalledWith(tx, 'intent-1', 5, 'REFUNDED');
    expect(outbox.emit).toHaveBeenCalledWith(
      tx,
      'RefundIssued',
      expect.objectContaining({ payerUserId: 'patient-1', refundAmount: '12.00', destination: 'ORIGINAL_METHOD' }),
    );
  });

  it('refunds a Kashier payment through Kashier only', async () => {
    const { paymentAttempts, gateway, kashier, useCase } = setup();
    paymentAttempts.listByPaymentIntentId.mockResolvedValue([{ ...attempt, gateway_transaction_id: 'TX-1', metadata: { gateway: 'kashier' } }]);

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 1, retrying: 0 });

    expect(kashier.refund).toHaveBeenCalledWith('attempt-1', '12.00', 'TX-1');
    expect(gateway.refund).not.toHaveBeenCalled();
  });

  it('asks each attempt\'s own gateway which one was paid', async () => {
    const { paymentAttempts, gateway, kashier, useCase } = setup();
    paymentAttempts.listByPaymentIntentId.mockResolvedValue([
      { ...attempt, id: 'attempt-2', gateway_reference: 'attempt-2', gateway_transaction_id: null, metadata: { gateway: 'kashier' } },
      { ...attempt, gateway_transaction_id: null },
    ]);
    kashier.queryTransaction.mockResolvedValue({ status: 'FAILED' });
    gateway.queryTransaction.mockResolvedValue({ status: 'PAID' });

    await useCase.execute(now);

    expect(kashier.queryTransaction).toHaveBeenCalledWith('attempt-2');
    expect(gateway.queryTransaction).toHaveBeenCalledTimes(1);
    expect(gateway.refund).toHaveBeenCalledWith('attempt-1', '12.00', undefined);
    expect(kashier.refund).not.toHaveBeenCalled();
  });

  it('looks for rows left PROCESSING longer than the stale window', async () => {
    const { refunds, prisma, useCase } = setup();
    await useCase.execute(now);
    expect(refunds.findDue).toHaveBeenCalledWith(prisma, { now, staleBefore: new Date('2026-12-23T09:50:00Z'), limit: 20 });
  });

  it('never calls the gateway for a refund another worker claimed', async () => {
    const { refunds, gateway, useCase } = setup();
    refunds.claim.mockResolvedValue(false);

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 0, retrying: 0 });
    expect(gateway.refund).not.toHaveBeenCalled();
  });

  it('finds the paid attempt at the gateway for payments older than gateway_transaction_id', async () => {
    const { paymentAttempts, gateway, useCase } = setup();
    paymentAttempts.listByPaymentIntentId.mockResolvedValue([
      { ...attempt, id: 'attempt-2', gateway_reference: 'attempt-2', gateway_transaction_id: null },
      { ...attempt, gateway_transaction_id: null },
    ]);
    gateway.queryTransaction.mockResolvedValueOnce({ status: 'FAILED' }).mockResolvedValueOnce({ status: 'PAID' });

    await useCase.execute(now);

    expect(gateway.refund).toHaveBeenCalledWith('attempt-1', '12.00', undefined);
  });

  it('does not refund, and retries later, when the gateway reports no paid attempt', async () => {
    const { paymentAttempts, gateway, refunds, useCase } = setup();
    paymentAttempts.listByPaymentIntentId.mockResolvedValue([{ ...attempt, gateway_transaction_id: null }]);
    gateway.queryTransaction.mockResolvedValue({ status: 'NOT_FOUND' });

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 0, retrying: 1 });
    expect(gateway.refund).not.toHaveBeenCalled();
    expect(refunds.releaseForRetry).toHaveBeenCalled();
  });

  it('refunds a Fawry payment by Fawry\'s own reference number', async () => {
    const { paymentIntents, paymentAttempts, fawry, gateway, useCase } = setup();
    paymentIntents.findById.mockResolvedValue({ ...intent, method: 'FAWRY' });
    paymentAttempts.listByPaymentIntentId.mockResolvedValue([{ ...attempt, metadata: { referenceCode: '963455678' } }]);

    await useCase.execute(now);

    expect(fawry.refund).toHaveBeenCalledWith('963455678', '12.00', 'DOCTOR_CANCELLED');
    expect(gateway.refund).not.toHaveBeenCalled();
  });

  it.each([
    [0, 5, 'warn'],
    [1, 10, 'warn'],
    [4, 80, 'error'],
    [20, 24 * 60, 'error'],
  ])('after %i earlier attempts a failure waits %i minutes and logs at %s level', async (attempts, minutes, level) => {
    const { refunds, gateway, outbox, prisma, useCase } = setup();
    refunds.findDue.mockResolvedValue([{ ...refund, attempts }]);
    gateway.refund.mockRejectedValue(new ExternalProviderError('Paymob', 502, new Error('Paymob responded 500')));

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 0, retrying: 1 });

    expect(refunds.releaseForRetry).toHaveBeenCalledWith(prisma, 'refund-1', 2, {
      nextAttemptAt: new Date(now.getTime() + minutes * 60_000),
      lastError: 'Paymob responded 500',
    });
    expect(refunds.markCompleted).not.toHaveBeenCalled();
    expect(outbox.emit).not.toHaveBeenCalled();
    expect(level === 'error' ? Logger.prototype.error : Logger.prototype.warn).toHaveBeenCalled();
  });

  it('one failing refund does not stop the next one', async () => {
    const { refunds, gateway, useCase } = setup();
    refunds.findDue.mockResolvedValue([refund, { ...refund, id: 'refund-2' }]);
    gateway.refund.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({});

    await expect(useCase.execute(now)).resolves.toEqual({ completed: 1, retrying: 1 });
  });
});
