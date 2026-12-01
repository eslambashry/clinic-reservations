import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/shared/kernel/prisma/prisma.service';

const providers = [
  { collection: 'pharmacies', branchField: 'pharmacy_branch_id', role: 'PHARMACY_STAFF', duplicateCode: 'PHARMACY_STAFF_ALREADY_PROVISIONED' },
  { collection: 'laboratories', branchField: 'lab_branch_id', role: 'LAB_STAFF', duplicateCode: 'LAB_STAFF_ALREADY_PROVISIONED' },
] as const;
const newPhone = () => '+2012' + String(randomInt(10000000, 100000000));

describe('Provider account onboarding (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: string;
  let patient: string;
  let patientPhone: string;
  const userPhones: string[] = [];
  const ids = { pharmacies: [] as string[], laboratories: [] as string[], addresses: [] as string[] };
  const name = 'Provider onboarding QA ' + randomUUID();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    await prisma.role.createMany({
      data: ['ADMIN', 'PATIENT', ...providers.map(({ role }) => role)].map((code) => ({ code, name: code })),
      skipDuplicates: true,
    });

    async function actor(role: 'ADMIN' | 'PATIENT') {
      const phone = newPhone();
      const user = await prisma.user.create({ data: { phone } });
      userPhones.push(phone);
      const membership = await prisma.roleMembership.create({
        data: { user_id: user.id, role_code: role, context_type: role },
      });
      const token = jwt.sign({ sub: user.id, roleMembershipId: membership.id, roleCode: role, contextType: role, permissions: [] });
      return { token, phone };
    }
    admin = (await actor('ADMIN')).token;
    ({ token: patient, phone: patientPhone } = await actor('PATIENT'));
  }, 30000);

  afterAll(async () => {
    if (!prisma) return;
    try {
      const users = await prisma.user.findMany({ where: { phone: { in: userPhones } }, select: { id: true } });
      const userIds = users.map(({ id }) => id);
      await prisma.$transaction([
        prisma.auditLog.deleteMany({ where: { actor_user_id: { in: userIds } } }),
        prisma.refreshToken.deleteMany({ where: { user_id: { in: userIds } } }),
        prisma.pharmacyStaffAssignment.deleteMany({ where: { user_id: { in: userIds } } }),
        prisma.labStaffAssignment.deleteMany({ where: { user_id: { in: userIds } } }),
        prisma.roleMembership.deleteMany({ where: { user_id: { in: userIds } } }),
        prisma.user.deleteMany({ where: { id: { in: userIds } } }),
        prisma.pharmacyBranch.deleteMany({ where: { pharmacy_id: { in: ids.pharmacies } } }),
        prisma.labBranch.deleteMany({ where: { laboratory_id: { in: ids.laboratories } } }),
        prisma.pharmacy.deleteMany({ where: { id: { in: ids.pharmacies } } }),
        prisma.laboratory.deleteMany({ where: { id: { in: ids.laboratories } } }),
        prisma.address.deleteMany({ where: { id: { in: ids.addresses } } }),
        prisma.outboxEvent.deleteMany({
          where: { OR: [...ids.pharmacies, ...ids.laboratories].map((id) => ({ payload: { path: ['providerId'], equals: id } }))
            .concat(ids.pharmacies.map((id) => ({ payload: { path: ['pharmacyId'], equals: id } })))
            .concat(ids.laboratories.map((id) => ({ payload: { path: ['laboratoryId'], equals: id } })))
            .concat(userIds.map((id) => ({ payload: { path: ['userId'], equals: id } }))) },
        }),
      ]);
    } finally {
      await app.close();
    }
  }, 30000);

  it.each(providers)('requires verification, controls duplicates and scopes the $role credential lifecycle', async ({
    collection, branchField, duplicateCode,
  }) => {
    const server = request(app.getHttpServer());
    const root = '/v1/' + collection;
    const asAdmin = (path: string) => server.post(path).set('Authorization', 'Bearer ' + admin);
    const makeProvider = async (suffix: string, withBranch = true) => {
      const { body } = await asAdmin(root).send({ legalName: name + suffix, brandName: name + suffix }).expect(201);
      const providerId: string = body.data.id;
      ids[collection].push(providerId);
      const path = root + '/' + providerId;
      if (!withBranch) return { path, branchId: '' };
      const branch = await asAdmin(path + '/branches').send({
        address: { line1: '1 QA Street', city: 'Cairo', regionCode: 'CAI', countryCode: 'EG', geoLat: 30.04, geoLng: 31.23 },
        phone: newPhone(),
        ianaTimezone: 'Africa/Cairo',
      }).expect(201);
      ids.addresses.push(branch.body.data.address_id);
      return { path, branchId: branch.body.data.id as string };
    };
    const first = await makeProvider(' First');
    const second = await makeProvider(' Second');
    const empty = await makeProvider(' Empty', false);
    const staffPath = first.path + '/staff';
    const phone = newPhone();
    const otherPhone = newPhone();
    userPhones.push(phone, otherPhone);
    const data = { phone, display_name: 'Provider QA Staff', [branchField]: first.branchId };

    await server.post(staffPath).set('Authorization', 'Bearer ' + patient).send(data).expect(403);
    const pending = await asAdmin(staffPath).send(data).expect(422);
    expect(pending.body.error.code).toBe('PROVIDER_VERIFICATION_REQUIRED');
    expect(await prisma.user.count({ where: { phone } })).toBe(0);
    await asAdmin(first.path + '/verify').expect(204);
    await asAdmin(second.path + '/verify').expect(204);
    await asAdmin(empty.path + '/verify').expect(204);
    await asAdmin(empty.path + '/staff').send({ phone, display_name: data.display_name }).expect(422);
    await asAdmin(staffPath).send({ ...data, [branchField]: second.branchId }).expect(404);
    const personalPhone = await asAdmin(staffPath).send({ ...data, phone: patientPhone }).expect(409);
    expect(personalPhone.body.error.code).toBe('PHONE_ALREADY_REGISTERED');

    const creates = await Promise.all([
      asAdmin(staffPath).set('Idempotency-Key', randomUUID()).send(data),
      asAdmin(staffPath).send({ ...data, phone: otherPhone }),
    ]);
    expect(creates.map(({ status }) => status).sort()).toEqual([201, 409]);
    const createdResponse = creates.find(({ status }) => status === 201)!;
    const created = createdResponse.body.data;
    const duplicate = creates.find(({ status }) => status === 409)!;
    expect(duplicate.body.error.code).toBe(duplicateCode);
    expect(createdResponse.headers['cache-control']).toBe('no-store');
    expect(typeof created.generated_password).toBe('string');
    expect(await prisma.user.count({ where: { phone: { in: [phone, otherPhone] } } })).toBe(1);

    const resetPath = staffPath + '/' + created.id + '/reset-password';
    const account = await server.get(staffPath).set('Authorization', 'Bearer ' + admin).expect(200);
    expect(Object.hasOwn(account.body.data, 'generated_password')).toBe(false);
    await server.post(resetPath).expect(401);
    await server.post(resetPath).set('Authorization', 'Bearer ' + patient).expect(403);
    await asAdmin(second.path + '/staff/' + created.id + '/reset-password').expect(404);
    await asAdmin(second.path + '/suspend').expect(204);
    const suspended = await asAdmin(second.path + '/staff').send({
      ...data, phone: created.phone, [branchField]: second.branchId,
    }).expect(422);
    expect(suspended.body.error.code).toBe('PROVIDER_VERIFICATION_REQUIRED');

    const login = (password: string) => server.post('/v1/auth/password/login').send({ phone: created.phone, password });
    const initial = (await login(created.generated_password).expect(201)).body.data;
    const sibling = (await login(created.generated_password).expect(201)).body.data;
    const selfChange = (password: string, currentPassword?: string) => server.post('/v1/auth/password/set')
      .set('Authorization', 'Bearer ' + initial.accessToken)
      .send({ password, ...(currentPassword && { current_password: currentPassword }) });
    const selfPassword = 'QaChange-' + randomUUID();
    await selfChange(selfPassword).expect(422);
    const wrong = await selfChange(selfPassword, 'Incorrect-1').expect(401);
    expect(wrong.body.error.code).toBe('WRONG_PASSWORD');
    await selfChange(selfPassword, created.generated_password).expect(204);
    await login(created.generated_password).expect(401);
    await server.post('/v1/auth/token/refresh').send({ refreshToken: sibling.refreshToken }).expect(401);
    const current = await server.post('/v1/auth/token/refresh').send({ refreshToken: initial.refreshToken }).expect(201);
    await server.post(resetPath).set('Authorization', 'Bearer ' + current.body.data.accessToken).expect(403);

    const reset = await asAdmin(resetPath).set('Idempotency-Key', randomUUID()).expect(200);
    const replacement = reset.body.data.generated_password;
    expect(reset.headers['cache-control']).toBe('no-store');
    expect(typeof replacement).toBe('string');
    expect(replacement !== created.generated_password && replacement !== selfPassword).toBe(true);
    expect(await prisma.auditLog.count({ where: { resource_id: created.id, action: { endsWith: '.reset_password' } } })).toBe(1);
    const identity = await prisma.user.findUniqueOrThrow({ where: { phone: created.phone } });
    expect(identity.password_hash !== replacement && identity.password_hash?.startsWith('$argon2')).toBe(true);
    await login(selfPassword).expect(401);
    await server.post('/v1/auth/token/refresh').send({ refreshToken: current.body.data.refreshToken }).expect(401);
    await login(replacement).expect(201);
    await server.delete(staffPath + '/' + created.id).set('Authorization', 'Bearer ' + admin).expect(204);
    await asAdmin(resetPath).expect(404);
  }, 30000);
});
