import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/shared/kernel/prisma/prisma.service';

/** Deleting an account ends its access at once, not when the access token expires. */
describe('Account deletion (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const userIds: string[] = [];

  async function patient(): Promise<{ id: string; token: string }> {
    const user = await prisma.user.create({ data: { phone: `+2016${randomUUID().slice(0, 8)}`, first_name: 'Delete', last_name: 'Test' } });
    userIds.push(user.id);
    const membership = await prisma.roleMembership.create({ data: { user_id: user.id, role_code: 'PATIENT', context_type: 'PATIENT' } });
    const token = app.get(JwtService).sign({ sub: user.id, roleMembershipId: membership.id, roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] });
    return { id: user.id, token };
  }

  const payments = (token: string) => request(app.getHttpServer()).get('/v1/payments/mine').set('Authorization', `Bearer ${token}`);
  const remove = (token: string) => request(app.getHttpServer()).delete('/v1/auth/me').set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.role.upsert({ where: { code: 'PATIENT' }, update: {}, create: { code: 'PATIENT', name: 'Patient' } });
  }, 60000);

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actor_user_id: { in: userIds } } });
    await prisma.roleMembership.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  }, 60000);

  it('rejects the old access token after deletion and leaves other accounts signed in', async () => {
    const leaving = await patient();
    const staying = await patient();
    await payments(leaving.token).expect(200);

    await remove(leaving.token).expect(204);

    await payments(leaving.token).expect(401);
    await payments(staying.token).expect(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: leaving.id } });
    expect(row.deleted_at).not.toBeNull();
    expect(row.first_name).not.toBe('Delete');
  });

  it('refuses deletion while the patient is still owed money', async () => {
    const owed = await patient();
    await prisma.wallet.create({ data: { user_id: owed.id, currency: 'EGP', balance: '15.00' } });

    const response = await remove(owed.token).expect(409);
    expect(response.body.error.code).toBe('ACCOUNT_HAS_WALLET_BALANCE');
    await payments(owed.token).expect(200);
  });
});
