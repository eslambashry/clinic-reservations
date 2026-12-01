import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { BeOnOtpSender } from './beon-otp-sender';

const testToken = 'test-only';
const phone = '+201000000000';
const code = '012345';
const build = (token: string | null = testToken) =>
  new BeOnOtpSender({ get: () => ({ beon: { token } }) } as unknown as ConfigService);

describe('BeOn OTP delivery', () => {
  afterEach(() => jest.restoreAllMocks());

  it('submits a backend-generated code intact, explicitly via SMS', async () => {
    const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ status: 200, data: { otp: code, message_id: 123 } }),
    );
    await expect(build().send(phone, code)).resolves.toBeUndefined();
    const [url, options] = request.mock.calls[0];
    expect(url).toBe('https://v3.api.beon.chat/api/v4/messages/otp');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'beon-token': testToken } });
    expect(JSON.parse(options?.body as string)).toEqual({
      phoneNumber: phone, name: 'Sehtin Plus User', type: 'sms', custom_code: code,
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, { message: 'rejected' }],
    [401, { message: 'unauthorized' }],
    [200, { status: 400, data: { otp: code, message_id: 123 } }],
    [200, { status: 200, data: { otp: '999999', message_id: 123 } }],
    [200, { status: 200, data: { otp: code } }],
  ])('rejects a non-acceptance response (HTTP %s) without exposing OTP or token', async (status, body) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body, { status }));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(build().send(phone, code)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    const log = JSON.stringify(warn.mock.calls);
    expect(log).not.toContain(code);
    expect(log).not.toContain(phone);
    expect(log).not.toContain(testToken);
  });

  it('does not retry on an uncertain transport failure', async () => {
    const send = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timeout'));
    await expect(build().send(phone, code)).rejects.toMatchObject({ code: 'GATEWAY_UNAVAILABLE' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses to send without the organization token', async () => {
    const send = jest.spyOn(globalThis, 'fetch');
    await expect(build(null).send(phone, code)).rejects.toMatchObject({ code: 'SMS_PROVIDER_NOT_CONFIGURED' });
    expect(send).not.toHaveBeenCalled();
  });
});
