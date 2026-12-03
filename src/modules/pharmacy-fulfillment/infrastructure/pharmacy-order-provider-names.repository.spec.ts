import { Prisma } from '@prisma/client';
import { PharmacyOrderRepository } from './pharmacy-order.repository';

const repo = new PharmacyOrderRepository();
const target = (orderId: string, pharmacyId: string, brand: string, legal = '') => ({
  pharmacy_order_id: orderId,
  pharmacy_branch: { pharmacy_id: pharmacyId, pharmacy: { brand_name: brand, legal_name: legal } },
});

describe('PharmacyOrderRepository: patient-facing provider names', () => {
  it('normalizes a real branch brand and uses the real legal name only when the brand is blank', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { id: 'brand', pharmacy: { brand_name: '  Synthetic Brand  ', legal_name: 'Synthetic Legal' } },
      { id: 'legal', pharmacy: { brand_name: '   ', legal_name: '  Synthetic Legal  ' } },
      { id: 'unknown', pharmacy: { brand_name: '', legal_name: ' ' } },
    ]);
    const db = { pharmacyBranch: { findMany } } as unknown as Prisma.TransactionClient;

    await expect(repo.findBrandNamesByBranchIds(db, ['brand', null, 'legal', 'unknown'])).resolves.toEqual(
      new Map([['brand', 'Synthetic Brand'], ['legal', 'Synthetic Legal']]),
    );
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['brand', 'legal', 'unknown'] } },
      select: { id: true, pharmacy: { select: { brand_name: true, legal_name: true } } },
    });
  });

  it('returns a destination only when all actual branch broadcasts point to one pharmacy organization', async () => {
    const findMany = jest.fn().mockResolvedValue([
      target('chosen', 'p1', 'Chose This Pharmacy'),
      target('same-organization', 'p2', 'Shared Chain'),
      target('same-organization', 'p2', 'Shared Chain'),
      target('different-organizations-same-label', 'p3', 'Same Label'),
      target('different-organizations-same-label', 'p4', 'Same Label'),
      target('legacy-legal', 'p5', ' ', 'Legal Pharmacy'),
      target('no-recorded-name', 'p6', '', ''),
      target('mixed-with-blank', 'p1', 'Named Candidate'),
      target('mixed-with-blank', 'p7', '', ''),
    ]);
    const db = { pharmacyOrderBroadcast: { findMany } } as unknown as Prisma.TransactionClient;
    const orders = ['chosen', 'same-organization', 'different-organizations-same-label', 'legacy-legal', 'no-recorded-name', 'mixed-with-blank', 'no-target'];

    await expect(repo.findSingleRoutedNamesByOrderIds(db, [...orders, 'chosen'])).resolves.toEqual(new Map([
      ['chosen', 'Chose This Pharmacy'],
      ['same-organization', 'Shared Chain'],
      ['legacy-legal', 'Legal Pharmacy'],
    ]));
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { pharmacy_order_id: { in: orders } },
      select: {
        pharmacy_order_id: true,
        pharmacy_branch: {
          select: { pharmacy_id: true, pharmacy: { select: { brand_name: true, legal_name: true } } },
        },
      },
    });
  });

  it('does not query any routing rows for an empty authorized order set', async () => {
    const findMany = jest.fn();
    const db = { pharmacyOrderBroadcast: { findMany } } as unknown as Prisma.TransactionClient;
    await expect(repo.findSingleRoutedNamesByOrderIds(db, [])).resolves.toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });
});
