import { DeclinePharmacyOrderBroadcastUseCase } from './decline-pharmacy-order-broadcast.use-case';
import { RejectPharmacyOrderUseCase } from './reject-pharmacy-order.use-case';

describe('DeclinePharmacyOrderBroadcastUseCase', () => {
  it('shares the broadcast-only transaction and preserves the legacy response', async () => {
    const actor = { sub: 'test-staff', contextType: 'PHARMACY_STAFF' } as any;
    const execute = jest.fn().mockResolvedValue({ pharmacyOrderId: 'test-id', status: 'REJECTED' });
    const useCase = new DeclinePharmacyOrderBroadcastUseCase({ execute } as unknown as RejectPharmacyOrderUseCase);
    await expect(useCase.execute('test-id', actor)).resolves.toEqual({ pharmacyOrderId: 'test-id', response: 'DECLINED' });
    expect(execute).toHaveBeenCalledWith('test-id', {}, actor, true);
  });
});
