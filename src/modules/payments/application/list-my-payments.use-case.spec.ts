import { Prisma } from '@prisma/client';
import { ListMyPaymentsUseCase } from './list-my-payments.use-case';

describe('ListMyPaymentsUseCase', () => {
  const at = new Date('2026-12-20T09:00:00Z');
  const slot = { start_at: new Date('2026-12-25T15:00:00Z'), affiliation: { doctor: { user: { first_name: 'Mona', last_name: 'Ali' } } } };
  const row = {
    id: 'intent-1', amount: new Prisma.Decimal('12'), currency: 'EGP', method: 'CARD', created_at: at,
    refunds: [] as unknown[], appointments: [{ id: 'appointment-1', slot }] as unknown[], appointment_hold: null as unknown, wallet_transactions: [] as unknown[],
  };
  const refund = { amount: new Prisma.Decimal('12'), reason: 'DOCTOR_CANCELLED', status: 'REQUESTED', attempts: 0, created_at: at, completed_at: null as Date | null };

  async function run(rows: unknown[], limit = 20) {
    const paymentIntents = { listPaidByPayer: jest.fn().mockResolvedValue(rows) };
    const result = await new ListMyPaymentsUseCase({} as any, paymentIntents as any).execute({ userId: 'patient-1', limit });
    return { result, paymentIntents };
  }

  it('lists a paid fee with its doctor and appointment, scoped to the caller', async () => {
    const { result, paymentIntents } = await run([row]);

    expect(paymentIntents.listPaidByPayer).toHaveBeenCalledWith(expect.anything(), { payerUserId: 'patient-1', cursor: undefined, limit: 20 });
    expect(result).toEqual({
      payments: [
        {
          id: 'intent-1', amount: '12.00', currency: 'EGP', method: 'CARD', status: 'PAID', paidAt: at.toISOString(),
          appointmentId: 'appointment-1', doctorName: 'Mona Ali', appointmentStartAt: '2026-12-25T15:00:00.000Z', refund: null,
        },
      ],
      nextCursor: null,
    });
  });

  it('shows a refund that has not reached the card yet as pending', async () => {
    const { result } = await run([{ ...row, refunds: [refund] }]);
    expect(result.payments[0]).toMatchObject({ status: 'REFUND_PENDING', refund: { amount: '12.00', destination: 'ORIGINAL_METHOD', completedAt: null } });
  });

  it('shows a refund the gateway accepted as refunded to the original method', async () => {
    const done = new Date('2026-12-21T09:00:00Z');
    const { result } = await run([{ ...row, refunds: [{ ...refund, status: 'COMPLETED', attempts: 1, completed_at: done }] }]);
    expect(result.payments[0]).toMatchObject({ status: 'REFUNDED', refund: { destination: 'ORIGINAL_METHOD', completedAt: done.toISOString() } });
  });

  it('does not claim an old refund reached the card: app balance when credited there, unknown otherwise', async () => {
    const old = { ...refund, status: 'COMPLETED' };
    const { result } = await run([
      { ...row, refunds: [old], wallet_transactions: [{ id: 'wt-1' }] },
      { ...row, refunds: [old] },
    ]);
    expect(result.payments.map((p) => p.refund?.destination)).toEqual(['APP_BALANCE', null]);
  });

  it('names the doctor from the hold when a late payment never became an appointment', async () => {
    const { result } = await run([{ ...row, appointments: [], appointment_hold: { slot }, refunds: [refund] }]);
    expect(result.payments[0]).toMatchObject({ appointmentId: null, doctorName: 'Mona Ali' });
  });

  it('pages with a cursor only when the page is full', async () => {
    const { result } = await run([row], 1);
    expect(result.nextCursor).toEqual(expect.any(String));
  });
});
