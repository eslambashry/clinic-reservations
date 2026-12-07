import { Inject, Injectable } from '@nestjs/common';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { RejectPharmacyOrderUseCase } from './reject-pharmacy-order.use-case';

export interface DeclinePharmacyOrderBroadcastResult {
  pharmacyOrderId: string;
  response: 'DECLINED';
}

/** Keep the legacy response and use the same transaction as the dashboard. */
@Injectable()
export class DeclinePharmacyOrderBroadcastUseCase {
  constructor(
    @Inject(RejectPharmacyOrderUseCase) private readonly rejectOrder: RejectPharmacyOrderUseCase,
  ) {}

  async execute(pharmacyOrderId: string, actor: AccessTokenPayload): Promise<DeclinePharmacyOrderBroadcastResult> {
    await this.rejectOrder.execute(pharmacyOrderId, {}, actor, true);
    return { pharmacyOrderId, response: 'DECLINED' };
  }
}
