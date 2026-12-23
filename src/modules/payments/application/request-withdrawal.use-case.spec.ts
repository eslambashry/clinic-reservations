import { Prisma } from '@prisma/client';
import { RequestWithdrawalUseCase } from './request-withdrawal.use-case';

describe('RequestWithdrawalUseCase minimum', () => {
  function setup(balance: string) {
    const tx = {} as any;
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const wallets = {
      getOrCreate: jest.fn().mockResolvedValue({ id: 'wallet-1', balance: new Prisma.Decimal(balance) }),
      debit: jest.fn().mockResolvedValue(true),
      findById: jest.fn().mockResolvedValue({ id: 'wallet-1', balance: new Prisma.Decimal(0) }),
    };
    const transactions = { create: jest.fn() };
    const withdrawals = {
      create: jest.fn().mockImplementation(async (_tx, input) => ({
        id: input.id,
        status: 'PENDING',
        amount: new Prisma.Decimal(input.amount),
        payout_method: input.payoutMethod,
        payout_account: input.payoutAccount,
        account_holder_name: input.accountHolderName,
        proof_file_url: null,
        reject_reason: null,
        created_at: new Date('2026-12-23T10:00:00Z'),
      })),
    };
    const serviceFee = { get: jest.fn().mockResolvedValue({ amount: '25.00', currency: 'EGP' }) };
    const listAdmins = { execute: jest.fn().mockResolvedValue(['admin-1', 'admin-2']) };
    const outbox = { emit: jest.fn() };
    const useCase = new RequestWithdrawalUseCase(
      prisma as any,
      wallets as any,
      transactions as any,
      withdrawals as any,
      serviceFee as any,
      {} as any,
      listAdmins as any,
      outbox as any,
    );
    const request = (amount: string) =>
      useCase.execute({ userId: 'patient-1', amount, accountHolderName: 'Test Patient', payoutMethod: 'WALLET_NUMBER', payoutAccount: '01000000000' });
    return { tx, wallets, withdrawals, outbox, request };
  }

  it('pays out a whole balance that is smaller than the minimum', async () => {
    const { tx, wallets, request } = setup('10.00');
    await expect(request('10')).resolves.toBeDefined();
    expect(wallets.debit).toHaveBeenCalledWith(tx, 'wallet-1', '10.00');
  });

  it.each(['10.00', '30.00'])('still rejects part of a balance below the minimum (balance %s)', async (balance) => {
    const { wallets, withdrawals, request } = setup(balance);
    await expect(request('9.00')).rejects.toMatchObject({ code: 'WITHDRAWAL_BELOW_MINIMUM' });
    expect(withdrawals.create).not.toHaveBeenCalled();
    expect(wallets.debit).not.toHaveBeenCalled();
  });

  it('notifies every admin in the same transaction, without the payout account or holder name', async () => {
    const { tx, withdrawals, outbox, request } = setup('100.00');
    await request('40');
    const withdrawalId = withdrawals.create.mock.calls[0][1].id;
    expect(outbox.emit.mock.calls).toEqual(
      ['admin-1', 'admin-2'].map((adminUserId) => [
        tx,
        'NewWithdrawalRequestForAdmin',
        { adminUserId, withdrawalId, amount: '40.00', currency: 'EGP' },
      ]),
    );
  });

  it('notifies no one when the balance cannot cover the request', async () => {
    const { wallets, outbox, request } = setup('100.00');
    wallets.debit.mockResolvedValue(false);
    await expect(request('140')).rejects.toMatchObject({ code: 'INSUFFICIENT_WALLET_BALANCE' });
    expect(outbox.emit).not.toHaveBeenCalled();
  });
});
