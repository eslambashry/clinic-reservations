import { KashierReturnController } from './kashier-return.controller';

describe('KashierReturnController', () => {
  function forward(paymentStatus: unknown) {
    const res = { set: jest.fn().mockReturnThis(), redirect: jest.fn() };
    new KashierReturnController().forward(paymentStatus, res as any);
    return res.redirect.mock.calls[0];
  }

  it('lands on the return page every released app build already watches for', () => {
    expect(forward('SUCCESS')).toEqual([302, '/v1/payments/paymob/return?success=true']);
    expect(forward('FAILURE')).toEqual([302, '/v1/payments/paymob/return?success=false']);
  });

  it.each([undefined, '//evil.example', ['SUCCESS'], { a: 1 }])('never echoes the query (%j)', (value) => {
    expect(forward(value)).toEqual([302, '/v1/payments/paymob/return?success=false']);
  });
});
