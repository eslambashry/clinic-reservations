import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InitiateOnlineAppointmentPaymentDto } from './initiate-online-appointment-payment.dto';

describe('InitiateOnlineAppointmentPaymentDto', () => {
  const billingData = { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com' };

  async function errorsFor(body: Record<string, unknown>) {
    return validate(plainToInstance(InitiateOnlineAppointmentPaymentDto, body), { whitelist: true, forbidNonWhitelisted: true });
  }

  it('accepts a CARD request with phone and billing data', async () => {
    await expect(errorsFor({ method: 'CARD', customer: { phone: '+201012345678' }, billingData })).resolves.toHaveLength(0);
  });

  it('rejects FAWRY (disabled: card and mobile wallet are the online methods)', async () => {
    const errors = await errorsFor({ method: 'FAWRY', customer: { phone: '+201012345678' }, billingData });
    expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'method' })]));
  });

  it('requires Paymob billing data for CARD', async () => {
    const errors = await errorsFor({ method: 'CARD', customer: { phone: '+201012345678' } });
    expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'billingData' })]));
  });

  it('rejects an empty phone number', async () => {
    const errors = await errorsFor({ method: 'CARD', customer: { phone: '' }, billingData });
    expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'customer' })]));
  });

  it('rejects the removed field paymentAmount', async () => {
    const errors = await errorsFor({ method: 'CARD', customer: { phone: '+201012345678' }, billingData, paymentAmount: '50.00' });
    expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'paymentAmount' })]));
  });

  describe('MOBILE_WALLET (Paymob, File 12 Part 57)', () => {
    it.each(['01012345678', '+201012345678'])('accepts wallet number %s without billing data', async (walletMobileNumber) => {
      await expect(
        errorsFor({ method: 'MOBILE_WALLET', customer: { phone: '+201012345678' }, walletMobileNumber }),
      ).resolves.toHaveLength(0);
    });

    it('requires walletMobileNumber', async () => {
      const errors = await errorsFor({ method: 'MOBILE_WALLET', customer: { phone: '+201012345678' } });
      expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'walletMobileNumber' })]));
    });

    it.each(['12345', '0201012345678', '+441012345678'])('rejects a non-Egyptian-mobile wallet number %s', async (walletMobileNumber) => {
      const errors = await errorsFor({ method: 'MOBILE_WALLET', customer: { phone: '+201012345678' }, walletMobileNumber });
      expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'walletMobileNumber' })]));
    });

    it('still accepts the deprecated walletProvider so older app versions validate', async () => {
      await expect(
        errorsFor({
          method: 'MOBILE_WALLET',
          customer: { phone: '+201012345678' },
          walletMobileNumber: '01012345678',
          walletProvider: 'VODAFONE_CASH',
        }),
      ).resolves.toHaveLength(0);
    });
  });
});
