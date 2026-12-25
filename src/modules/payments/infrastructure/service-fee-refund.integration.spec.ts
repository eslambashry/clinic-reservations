import dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { OnlinePaymentGateways } from '../application/online-payment-gateways';
import { ProcessPendingRefundsUseCase } from '../application/process-pending-refunds.use-case';
import { RequestServiceFeeRefundUseCase } from '../application/request-service-fee-refund.use-case';
import { PaymentAttemptRepository } from './payment-attempt.repository';
import { PaymentIntentRepository } from './payment-intent.repository';
import { RefundRepository } from './refund.repository';

dotenv.config();

/**
 * File 12 Part 59 against a real Postgres: however many requests and workers
 * race, one service fee is sent back once and in full. The gateway is a
 * stand-in; no real transaction is made.
 */
describe('Service-fee refund (integration)', () => {
  const prisma = new PrismaService(new ConfigService());
  const intents = new PaymentIntentRepository();
  const refunds = new RefundRepository();
  const request = new RequestServiceFeeRefundUseCase(intents, refunds, { execute: jest.fn() } as never);
  const gateway = { refund: jest.fn(), queryTransaction: jest.fn() };
  const gateways = new OnlinePaymentGateways(gateway as never, {} as never, new ConfigService());
  const worker = () =>
    new ProcessPendingRefundsUseCase(prisma, refunds, intents, new PaymentAttemptRepository(), gateways, {} as never, new OutboxService());

  let userId: string;
  let intentId: string;

  const requestRefund = () =>
    prisma.$transaction((tx) => request.execute(tx, { paymentIntentId: intentId, reason: 'DOCTOR_CANCELLED' }));

  beforeAll(async () => {
    await prisma.$connect();
    const user = await prisma.user.create({ data: { phone: `+2015${randomUUID().slice(0, 8)}`, first_name: 'Refund', last_name: 'Test' } });
    userId = user.id;
    // Other suites' leftovers must not reach the stand-in gateway's call count.
    await prisma.refund.deleteMany({ where: { status: { in: ['REQUESTED', 'PROCESSING'] } } });
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    // Slow enough that the racing workers overlap.
    gateway.refund.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { gatewayRefundReference: 'refund-ref' };
    });
    const intent = await prisma.paymentIntent.create({
      data: {
        payer_user_id: userId,
        payable_type: 'APPOINTMENT',
        payable_id: randomUUID(),
        amount: '15.00',
        currency: 'EGP',
        method: 'CARD',
        status: 'CAPTURED',
        idempotency_key: randomUUID(),
        payment_attempts: { create: { status: 'SUCCEEDED', gateway_reference: randomUUID(), gateway_transaction_id: '12345' } },
      },
    });
    intentId = intent.id;
  });

  afterEach(() => prisma.paymentIntent.delete({ where: { id: intentId } }));

  afterAll(async () => {
    await prisma.outboxEvent.deleteMany({ where: { payload: { path: ['payerUserId'], equals: userId } } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('records one refund of the whole fee when several requests race', async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, requestRefund));
    expect(outcomes.some((outcome) => outcome.status === 'fulfilled')).toBe(true);

    const rows = await prisma.refund.findMany({ where: { payment_intent_id: intentId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'REQUESTED', attempts: 0 });
    expect(rows[0].amount.toFixed(2)).toBe('15.00');
  });

  it('sends the money once when several workers race, then refuses another refund', async () => {
    await requestRefund();
    await Promise.all([worker().execute(), worker().execute(), worker().execute()]);

    expect(gateway.refund).toHaveBeenCalledTimes(1);
    expect(gateway.refund).toHaveBeenCalledWith(expect.any(String), '15.00', '12345');
    expect(await prisma.refund.findFirstOrThrow({ where: { payment_intent_id: intentId } })).toMatchObject({
      status: 'COMPLETED',
      gateway_refund_reference: 'refund-ref',
    });
    expect((await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } })).status).toBe('REFUNDED');

    await expect(requestRefund()).resolves.toEqual({ refundAmount: '0.00' });
    await worker().execute();
    expect(gateway.refund).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused refund open and shows it to admins', async () => {
    gateway.refund.mockRejectedValueOnce(new Error('gateway refused'));
    await requestRefund();
    await expect(worker().execute()).resolves.toEqual({ completed: 0, retrying: 1 });

    const failing = await refunds.listFailing(prisma, { staleBefore: new Date(0), limit: 10 });
    expect(failing).toHaveLength(1);
    expect(failing[0]).toMatchObject({ attempts: 1, last_error: 'gateway refused', payment_intent: { id: intentId } });
    expect((await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } })).status).toBe('CAPTURED');
  });
});
