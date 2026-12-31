import { OnlinePaymentGateways } from './online-payment-gateways';

describe('OnlinePaymentGateways', () => {
  const paymob = { name: 'paymob' };
  const kashier = { name: 'kashier' };
  const build = (onlinePayments?: object) => new OnlinePaymentGateways(paymob as any, kashier as any, { get: () => onlinePayments } as any);

  it('uses the configured gateway for new payments, Paymob by default', () => {
    expect(build().active).toBe('paymob');
    expect(build({ provider: 'kashier' }).active).toBe('kashier');
  });

  it('keeps both gateways reachable whichever one is active', () => {
    const gateways = build({ provider: 'kashier' });
    expect(gateways.get('paymob')).toBe(paymob);
    expect(gateways.get('kashier')).toBe(kashier);
  });

  it.each([
    [{ gateway: 'kashier' }, 'kashier'],
    [{ gateway: 'paymob' }, 'paymob'],
    [{ gatewayReference: 'legacy' }, 'paymob'],
    [null, 'paymob'],
    [['kashier'], 'paymob'],
  ])('routes an attempt with metadata %j to %s, ignoring the active gateway', (metadata, expected) => {
    expect(build({ provider: 'kashier' }).forAttempt(metadata as any)).toBe(expected);
  });
});
