import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/shared/kernel/prisma/prisma.service';

describe('Laboratory and pharmacy discovery (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminId: string;
  let auth: string;
  const pharmacyIds: string[] = [];
  const labIds: string[] = [];
  const addressIds: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    prisma = app.get(PrismaService);
    const admin = await prisma.user.create({
      data: { phone: '+2011' + randomInt(10000000, 100000000), first_name: 'Partner', last_name: 'QA' },
    });
    adminId = admin.id;
    await prisma.role.upsert({ where: { code: 'ADMIN' }, create: { code: 'ADMIN', name: 'Admin' }, update: {} });
    const membership = await prisma.roleMembership.create({
      data: { user_id: adminId, role_code: 'ADMIN', context_type: 'ADMIN' },
    });
    auth = 'Bearer ' + app.get(JwtService).sign({
      sub: adminId, roleMembershipId: membership.id, roleCode: 'ADMIN', contextType: 'ADMIN', permissions: [],
    });
  }, 30000);

  afterAll(async () => {
    try {
      if (prisma && adminId) {
        await prisma.auditLog.deleteMany({ where: { actor_user_id: adminId } });
        await prisma.pharmacy.deleteMany({ where: { id: { in: pharmacyIds } } });
        await prisma.laboratory.deleteMany({ where: { id: { in: labIds } } });
        await prisma.address.deleteMany({ where: { id: { in: addressIds } } });
        await prisma.roleMembership.deleteMany({ where: { user_id: adminId } });
        await prisma.user.delete({ where: { id: adminId } });
      }
    } finally {
      await app?.close();
    }
  }, 30000);

  it.each([
    { label: 'pharmacy', providerRoute: 'pharmacies', branchRoute: 'pharmacy-branches', capability: 'deliveryCapable', providerIds: pharmacyIds },
    { label: 'lab', providerRoute: 'laboratories', branchRoute: 'lab-branches', capability: 'homeCollectionCapable', providerIds: labIds },
  ])('shows a verified $label within the selected radius and hides it again when suspended', async ({
    label, providerRoute, branchRoute, capability, providerIds,
  }) => {
    const server = request(app.getHttpServer());
    const name = 'Discovery ' + randomUUID();
    const provider = await server.post('/v1/' + providerRoute)
      .set('Authorization', auth).send({ legalName: name, brandName: name }).expect(201);
    expect(provider.body.data.status).toBe('PENDING');
    const providerId: string = provider.body.data.id;
    providerIds.push(providerId);
    const manageBranch = '/v1/' + providerRoute + '/' + providerId + '/branches';
    const branch = {
      phone: '+201001234567',
      ianaTimezone: 'Africa/Cairo',
      [capability]: true,
      address: { line1: 'QA Near ' + label, city: 'Cairo', regionCode: 'CAI', countryCode: 'EG' },
    };
    await server.post(manageBranch).set('Authorization', auth).send(branch).expect(400);
    const createBranch = async (geoLat: number, geoLng: number, capable = true) => {
      const response = await server.post(manageBranch).set('Authorization', auth)
        .send({ ...branch, [capability]: capable, address: { ...branch.address, geoLat, geoLng } }).expect(201);
      const result = response.body.data;
      expect(result.status).toBe('VERIFIED');
      addressIds.push(result.address_id);
      return result;
    };
    const near = await createBranch(30.0444, 31.2357);
    const further = await createBranch(30.0800, 31.2357, false);
    const far = await createBranch(28.0912, 30.7601);
    const cairo = { lat: 30.0450, lng: 31.2357, radiusKm: 15 };
    const minya = { lat: 28.0912, lng: 30.7601, radiusKm: 15 };
    const search = async (filters: Record<string, string | number | boolean> = {}) => {
      const response = await server.get('/v1/' + branchRoute + '/search')
        .query({ q: name, ...filters }).expect(200);
      return response.body.data.items as { branchId: string; distanceKm: number | null }[];
    };
    const searchIds = async (filters?: Record<string, string | number | boolean>) =>
      (await search(filters)).map(({ branchId }) => branchId);
    expect(await searchIds(cairo)).not.toContain(near.id);

    await server.post('/v1/' + providerRoute + '/' + providerId + '/verify')
      .set('Authorization', auth).expect(204);
    const nearby = await search(cairo);
    expect(nearby.map(({ branchId }) => branchId)).toEqual([near.id, further.id]);
    expect(nearby[0].distanceKm).toBeLessThan(0.2);
    expect(nearby[1].distanceKm).toBeGreaterThan(nearby[0].distanceKm!);
    expect(await searchIds(minya)).toEqual([far.id]);
    expect(await searchIds({ ...cairo, [capability]: true })).toEqual([near.id]);

    // Simulate historic data without a map pin, then fix it through the admin API.
    await prisma.address.update({ where: { id: near.address_id }, data: { geo_lat: null, geo_lng: null } });
    expect(await searchIds(cairo)).toEqual([further.id]);
    expect(await searchIds()).toContain(near.id);
    await server.patch('/v1/' + branchRoute + '/' + near.id).set('Authorization', auth)
      .send({ address: { geoLat: 30.0444, geoLng: 31.2357 } }).expect(200);
    expect(await searchIds(cairo)).toEqual([near.id, further.id]);

    await server.post('/v1/' + providerRoute + '/' + providerId + '/suspend')
      .set('Authorization', auth).expect(204);
    expect(await searchIds(cairo)).toEqual([]);
    expect(await searchIds(minya)).toEqual([]);
    expect(await searchIds()).toEqual([]);
  }, 30000);
});
