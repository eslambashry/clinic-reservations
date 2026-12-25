import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { TRUST_PROXY_HOPS } from '../config/constants';

@Controller('ping')
class PingController {
  @Get()
  ping() {
    return 'ok';
  }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1 }])],
  controllers: [PingController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
class PingModule {}

describe('rate limiting behind Cloud Run (TRUST_PROXY_HOPS)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [PingModule] }).compile()).createNestApplication<NestExpressApplication>();
    app.set('trust proxy', TRUST_PROXY_HOPS);
    await app.init();
  });
  afterAll(() => app.close());

  const from = (forwardedFor: string) => request(app.getHttpServer()).get('/ping').set('X-Forwarded-For', forwardedFor);

  it('gives each client its own allowance', async () => {
    await from('198.51.100.1').expect(200);
    await from('198.51.100.2').expect(200);
    await from('198.51.100.1').expect(429);
  });

  it('cannot be bypassed by a client that sends its own X-Forwarded-For', async () => {
    await from('203.0.113.1, 198.51.100.3').expect(200);
    await from('203.0.113.2, 198.51.100.3').expect(429);
  });
});
