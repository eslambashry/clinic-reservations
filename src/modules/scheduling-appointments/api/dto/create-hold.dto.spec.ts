import { ValidationPipe } from '@nestjs/common';
import { UpdateMeDto } from '../../../identity-auth/api/dto/update-me.dto';
import { CreateHoldDto } from './create-hold.dto';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const ids = {
  doctorClinicAffiliationId: '11111111-1111-4111-8111-111111111111',
  slotId: '22222222-2222-4222-8222-222222222222',
  patientId: '33333333-3333-4333-8333-333333333333',
};
const residence = { governorate: 'DAK', city: 'ميت غمر', area: 'دنديط' };
const bookedFor = { fullName: 'فاطمة أحمد', phone: '+201001234567', residence };

describe('CreateHoldDto', () => {
  const validate = (body: unknown) => pipe.transform(body, { type: 'body', metatype: CreateHoldDto });

  it('still accepts the request already-installed apps send', async () => {
    await expect(validate(ids)).resolves.toEqual(ids);
  });

  it('accepts another person and tidies the typed text', async () => {
    await expect(
      validate({ ...ids, bookedFor: { ...bookedFor, fullName: '  فاطمة   أحمد ', residence: { governorate: 'DAK', city: ' ميت غمر\n' } } }),
    ).resolves.toMatchObject({ bookedFor: { fullName: 'فاطمة أحمد', residence: { city: 'ميت غمر' } } });
  });

  it.each([
    ['no name', { ...bookedFor, fullName: undefined }],
    ['a blank name', { ...bookedFor, fullName: '    ' }],
    ['an over-long name', { ...bookedFor, fullName: 'م'.repeat(101) }],
    ['no phone', { ...bookedFor, phone: undefined }],
    ['a phone that is not an Egyptian mobile', { ...bookedFor, phone: '01001234567' }],
    ['no residence', { ...bookedFor, residence: undefined }],
    ['an unknown governorate', { ...bookedFor, residence: { ...residence, governorate: 'XXX' } }],
    ['no city', { ...bookedFor, residence: { governorate: 'DAK' } }],
    ['a blank city', { ...bookedFor, residence: { ...residence, city: '  ' } }],
    ['an over-long city', { ...bookedFor, residence: { ...residence, city: 'م'.repeat(81) } }],
    ['an over-long area', { ...bookedFor, residence: { ...residence, area: 'م'.repeat(121) } }],
    ['a non-object', 'فاطمة'],
    ['a list', [bookedFor]],
    ['an unknown field', { ...bookedFor, nationalId: '1' }],
  ])('rejects %s', async (_label, value) => {
    await expect(validate({ ...ids, bookedFor: value })).rejects.toMatchObject({ status: 400 });
  });
});

describe('UpdateMeDto residence', () => {
  const validate = (body: unknown) => pipe.transform(body, { type: 'body', metatype: UpdateMeDto });

  it('is optional and accepts a residence without an area', async () => {
    await expect(validate({ display_name: 'Mona' })).resolves.toEqual({ display_name: 'Mona' });
    await expect(validate({ residence: { governorate: 'CAI', city: 'المعادي' } })).resolves.toEqual({ residence: { governorate: 'CAI', city: 'المعادي' } });
  });

  it('rejects half a residence', async () => {
    await expect(validate({ residence: { governorate: 'CAI' } })).rejects.toMatchObject({ status: 400 });
    await expect(validate({ residence: { city: 'المعادي' } })).rejects.toMatchObject({ status: 400 });
  });
});
