import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../../shared/config/configuration';
import { KASHIER_GATEWAY, PAYMENT_GATEWAY, PaymentGatewayPort } from './ports/payment-gateway.port';

/** The hosted-page gateways that can take `CARD` and `MOBILE_WALLET` (File 12 Part 58). `FAWRY` has its own port. */
export type OnlineGatewayProvider = 'paymob' | 'kashier';

/**
 * File 12 Part 58: picks the `PaymentGatewayPort` for `CARD`/`MOBILE_WALLET`.
 *
 * `active` (from `ONLINE_PAYMENT_PROVIDER`) is only for NEW attempts. Each
 * attempt is stamped with the gateway it was sent to
 * (`PaymentAttempt.metadata.gateway`), and anything that later asks a gateway
 * about that attempt must go through `forAttempt`, never `active`: after a
 * switch, the payments already in flight still live on the old gateway, and
 * asking the wrong one answers "not found" for money that was really taken.
 */
@Injectable()
export class OnlinePaymentGateways {
  constructor(
    @Inject(PAYMENT_GATEWAY) private readonly paymob: PaymentGatewayPort,
    @Inject(KASHIER_GATEWAY) private readonly kashier: PaymentGatewayPort,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  get active(): OnlineGatewayProvider {
    return this.config.get<AppConfig['onlinePayments']>('onlinePayments')?.provider ?? 'paymob';
  }

  get(provider: OnlineGatewayProvider): PaymentGatewayPort {
    return provider === 'kashier' ? this.kashier : this.paymob;
  }

  /** Attempts created before Part 58 carry no stamp; all of those went to Paymob. */
  forAttempt(metadata: Prisma.JsonValue | null | undefined): OnlineGatewayProvider {
    const isObject = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata);
    return isObject && metadata.gateway === 'kashier' ? 'kashier' : 'paymob';
  }
}
