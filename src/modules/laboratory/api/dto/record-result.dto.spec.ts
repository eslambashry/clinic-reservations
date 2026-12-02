import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { RecordResultDto } from './record-result.dto';

describe('RecordResultDto multipart metadata', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: RecordResultDto });

  it('accepts the dashboard multipart form size and normalizes it to a number', async () => {
    await expect(validate({ fileLabel: 'SYNTHETIC.pdf', sizeKb: '210' })).resolves.toMatchObject({
      fileLabel: 'SYNTHETIC.pdf',
      sizeKb: 210,
    });
  });

  it('still accepts an optional integer sent as JSON', async () => {
    await expect(validate({ sizeKb: 210 })).resolves.toMatchObject({ sizeKb: 210 });
    await expect(validate({ fileLabel: 'Synthetic report' })).resolves.toMatchObject({ fileLabel: 'Synthetic report' });
  });

  it.each(['', '1.5', '2e2', 'not a number', '0', '1000001', ['210']])('rejects invalid sizes: %j', async (sizeKb) => {
    await expect(validate({ sizeKb })).rejects.toBeInstanceOf(BadRequestException);
  });
});
