import { PaymobReturnController } from './paymob-return.controller';

describe('PaymobReturnController', () => {
  function fakeResponse() {
    const res = {
      status: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
    };
    return res;
  }

  it('serves a static, uncached Arabic HTML page with a locked-down CSP', () => {
    const res = fakeResponse();

    new PaymobReturnController().returnPage('true', res as any);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.type).toHaveBeenCalledWith('html');
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      }),
    );
    const html = res.send.mock.calls[0][0] as string;
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('ارجع إلى تطبيق صحتين بلس');
  });

  it('never claims the payment succeeded — the webhook is the only confirmation', () => {
    const res = fakeResponse();

    new PaymobReturnController().returnPage('true', res as any);

    const html = res.send.mock.calls[0][0] as string;
    expect(html).not.toMatch(/تم الدفع بنجاح|تم تأكيد الحجز/);
    expect(html).toContain('جارٍ تأكيد الدفع');
  });

  it('says the payment did not complete on success=false, without any claim about money', () => {
    const res = fakeResponse();

    new PaymobReturnController().returnPage('false', res as any);

    const html = res.send.mock.calls[0][0] as string;
    expect(html).toContain('لم تكتمل عملية الدفع');
    expect(html).not.toContain('جارٍ تأكيد الدفع');
  });

  it.each([undefined, '<script>alert(1)</script>', ['false', 'x']])('falls back to the neutral page and never echoes the query (%p)', (success) => {
    const res = fakeResponse();

    new PaymobReturnController().returnPage(success, res as any);

    const html = res.send.mock.calls[0][0] as string;
    expect(html).toContain('جارٍ تأكيد الدفع');
    expect(html).not.toContain('<script');
  });
});
