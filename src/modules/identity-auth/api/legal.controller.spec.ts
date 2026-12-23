import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RequestContextService } from '../../../shared/core/context/request-context.service';
import { ResponseInterceptor } from '../../../shared/core/http/response.interceptor';
import { LegalController } from './legal.controller';

describe('LegalController', () => {
  let app: INestApplication;
  const c = new LegalController();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [LegalController] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalInterceptors(new ResponseInterceptor(new RequestContextService()));
    await app.init();
  });

  afterAll(async () => { await app.close(); });

  it('keeps serving the existing Arabic RTL terms', () => {
    expect(c.terms()).toContain('<html lang="ar" dir="rtl">');
    expect(c.terms()).toContain('الشروط والأحكام');
  });

  it.each([
    ['privacy', 'https://www.mirvantech.com/ar/privacy'],
    ['delete-account', 'https://www.mirvantech.com/ar/delete-account'],
  ])('forwards the legacy %s link to the canonical website', async (route, url) => {
    const response = await request(app.getHttpServer()).get(`/v1/legal/${route}`).expect(307);
    expect(response.headers.location).toBe(url);
    expect(response.text).not.toContain('optima-clinic.com');
  });
});
