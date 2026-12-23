import 'reflect-metadata';
import { ROLES_KEY } from '../../../shared/core/auth/roles.decorator';
import { FinanceController } from './finance.controller';

describe('FinanceController', () => {
  const summary = { execute: jest.fn().mockResolvedValue('sum') };
  const ledger = { execute: jest.fn() };
  const failingRefunds = { execute: jest.fn().mockResolvedValue({ items: [], totalCount: 0 }) };
  const controller = new FinanceController(summary as any, ledger as any, failingRefunds as any);

  it('summary delegates', async () => {
    const q = { from: 'x' } as any;
    await expect(controller.summary(q)).resolves.toBe('sum');
    expect(summary.execute).toHaveBeenCalledWith(q);
  });

  it('refunds uses the requested limit, or 100', async () => {
    await controller.refunds({});
    expect(failingRefunds.execute).toHaveBeenLastCalledWith(100);
    await controller.refunds({ limit: 5 });
    expect(failingRefunds.execute).toHaveBeenLastCalledWith(5);
  });

  it('is open to admins only', () => {
    expect(Reflect.getMetadata(ROLES_KEY, FinanceController)).toEqual(['ADMIN']);
  });

  it('no longer exposes the provider ledger endpoint (disabled)', () => {
    expect((controller as any).ledger).toBeUndefined();
  });
});
