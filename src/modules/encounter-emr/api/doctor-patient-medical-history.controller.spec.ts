import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { Request, Response, NextFunction } from 'express';
import { RbacGuard } from '../../../shared/core/auth/rbac.guard';
import { RequestContextService } from '../../../shared/core/context/request-context.service';
import { ErrorEnvelopeFilter } from '../../../shared/core/errors/error-envelope.filter';
import { ResponseInterceptor } from '../../../shared/core/http/response.interceptor';
import { DoctorPatientMedicalHistoryService } from '../application/doctor-patient-medical-history.service';
import { DoctorPatientMedicalHistoryController } from './doctor-patient-medical-history.controller';

const patient = '4fb419af-d86e-4cb0-9fd0-1f258f1fb12b';
const entry = 'ebdb914a-45d4-43f2-8500-87b8f45f5e73';
const path = `/v1/doctors/me/patients/${patient}/medical-history`;
const note = { title: 'Synthetic', notes: 'Fictitious fixture' };

describe('doctor medical history HTTP contract', () => {
  let app: INestApplication;
  const service = { list: jest.fn(), create: jest.fn(), update: jest.fn(), remove: jest.fn() };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DoctorPatientMedicalHistoryController],
      providers: [{ provide: DoctorPatientMedicalHistoryService, useValue: service }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.use((req: Request & { user?: unknown }, _response: Response, next: NextFunction) => {
      const role = req.header('x-test-role');
      if (role) req.user = { sub: 'fixture', contextType: role, roleMembershipId: 'membership', permissions: [] };
      next();
    });
    const context = new RequestContextService();
    app.useGlobalGuards(new RbacGuard(app.get(Reflector)));
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new ErrorEnvelopeFilter(context));
    app.useGlobalInterceptors(new ResponseInterceptor(context));
    await app.init();
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(async () => { await app?.close(); });

  it('envelopes the doctor list and prevents caching', async () => {
    service.list.mockResolvedValue({ items: [], nextCursor: null });
    const result = await request(app.getHttpServer()).get(path).set('x-test-role', 'DOCTOR').expect(200);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.body).toMatchObject({ success: true, data: { items: [], nextCursor: null } });
  });

  it('trims input and rejects blank, unexpected and oversized fields', async () => {
    service.create.mockResolvedValue({ id: entry, version: 1 });
    await request(app.getHttpServer()).post(path).set('x-test-role', 'DOCTOR').send({ title: ' Synthetic  ', notes: ' Fictitious fixture ' }).expect(201);
    expect(service.create).toHaveBeenCalledWith(expect.anything(), patient, note);
    for (const invalid of [{ ...note, title: '   ' }, { ...note, notes: 'x'.repeat(4001) }, { ...note, doctorId: 'client-supplied' }]) {
      await request(app.getHttpServer()).post(path).set('x-test-role', 'DOCTOR').send(invalid).expect(400);
    }
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it('requires an integer edit version, passes delete query version, and returns no content', async () => {
    service.update.mockResolvedValue({ id: entry, version: 2 });
    await request(app.getHttpServer()).patch(`${path}/${entry}`).set('x-test-role', 'DOCTOR').send(note).expect(400);
    await request(app.getHttpServer()).patch(`${path}/${entry}`).set('x-test-role', 'DOCTOR').send({ ...note, version: 1 }).expect(200);
    expect(service.update).toHaveBeenCalledWith(expect.anything(), patient, entry, 1, note);
    await request(app.getHttpServer()).delete(`${path}/${entry}`).set('x-test-role', 'DOCTOR').query({ version: '1e0' }).expect(400);
    const result = await request(app.getHttpServer()).delete(`${path}/${entry}`).set('x-test-role', 'DOCTOR').query({ version: 2 }).expect(204);
    expect(result.text).toBe('');
    expect(service.remove).toHaveBeenCalledWith(expect.anything(), patient, entry, 2);
  });

  it('does not let clinic assistants read or mutate medical history', async () => {
    await request(app.getHttpServer()).get(path).set('x-test-role', 'CLINIC_STAFF').expect(403);
    await request(app.getHttpServer()).post(path).set('x-test-role', 'CLINIC_STAFF').send(note).expect(403);
    await request(app.getHttpServer()).patch(`${path}/${entry}`).set('x-test-role', 'CLINIC_STAFF').send({ ...note, version: 1 }).expect(403);
    await request(app.getHttpServer()).delete(`${path}/${entry}`).set('x-test-role', 'CLINIC_STAFF').query({ version: 1 }).expect(403);
    expect(service.list).not.toHaveBeenCalled();
    expect(service.create).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
  });
});
