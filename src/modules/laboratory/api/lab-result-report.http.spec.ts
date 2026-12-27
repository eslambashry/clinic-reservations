import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AuditService } from '../../audit/application/audit.service';
import { GetActiveRoleMembershipUseCase } from '../../identity-auth/application/get-active-role-membership.use-case';
import { GetUserSummaryUseCase } from '../../identity-auth/application/get-user-summary.use-case';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { ErrorEnvelopeFilter } from '../../../shared/core/errors/error-envelope.filter';
import { RequestContextService } from '../../../shared/core/context/request-context.service';
import { IdempotencyInterceptor } from '../../../shared/core/idempotency/idempotency-key.interceptor';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { MEDIA_STORAGE } from '../../../shared/kernel/storage/media-storage.port';
import type { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { GetOrderPatientNamesUseCase } from '../../prescriptions/application/get-order-patient-names.use-case';
import { GetCustodyEventsUseCase } from '../application/get-custody-events.use-case';
import { GetLabOrderUseCase } from '../application/get-lab-order.use-case';
import { ListLabOrdersUseCase } from '../application/list-lab-orders.use-case';
import { RecordResultUseCase } from '../application/record-result.use-case';
import { LabOrderItemRepository } from '../infrastructure/lab-order-item.repository';
import { LabOrderNoteRepository } from '../infrastructure/lab-order-note.repository';
import { LabOrderRepository } from '../infrastructure/lab-order.repository';
import { LabResultRepository, NewLabResultDocument } from '../infrastructure/lab-result.repository';
import { LabOrdersController } from './lab-orders.controller';

function makeSyntheticPdf() {
  let pdf = '%PDF-1.4\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] >>',
  ];
  const offsets = objects.map((obj, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${obj}\nendobj\n`;
    return offset.toString().padStart(10, '0');
  });
  const xref = pdf.length;
  pdf += `xref\n0 4\n0000000000 65535 f \n${offsets.map((o) => o + ' 00000 n \n').join('')}`;
  pdf += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

describe('Lab reports over multipart HTTP (synthetic)', () => {
  let app: INestApplication;
  const branchId = randomUUID();
  const orderId = randomUUID();
  const patientId = randomUUID();
  const staffId = randomUUID();
  const foreignStaffId = randomUUID();
  const reportId = randomUUID();
  const now = new Date();
  const actors: Record<string, Pick<AccessTokenPayload, 'sub' | 'contextType'>> = {
    staff: { sub: staffId, contextType: 'LAB_STAFF' },
    'foreign-staff': { sub: foreignStaffId, contextType: 'LAB_STAFF' },
    owner: { sub: patientId, contextType: 'PATIENT' },
    stranger: { sub: randomUUID(), contextType: 'PATIENT' },
  };
  const pdf = makeSyntheticPdf();
  const privateUrl = 'https://example.invalid/lab-results/' + reportId + '.pdf';
  const signedUrl = privateUrl + '?private-test-signature';
  const storage = {
    upload: jest.fn().mockResolvedValue({ url: privateUrl }),
    getSignedUrl: jest.fn().mockReturnValue(signedUrl),
  };
  const state = {
    id: orderId, status: 'IN_ANALYSIS', lab_branch_id: branchId, patient_id: patientId, version: 3,
    collection_type: 'VISIT', created_at: now, updated_at: now,
  };
  const documents: unknown[] = [];
  const outbox = { emit: jest.fn() };

  beforeAll(async () => {
    const mockers = new Map<unknown, unknown>([
      [PrismaService, { $transaction: async (fn: (db: object) => Promise<unknown>) => fn({}) }],
      [LabOrderRepository, {
        findById: (_: unknown, id: string) => id === orderId ? state : null,
        findForPatient: (_: unknown, id: string) => id === patientId ? [state] : [],
        findBrandNamesByBranchIds: jest.fn().mockResolvedValue(new Map([[branchId, 'Synthetic Lab']])),
        setStatus: (_: unknown, __: string, ___: number, status: string) => { state.status = status; },
      }],
      [LabOrderItemRepository, { findByOrderId: jest.fn().mockResolvedValue([]) }],
      [LabOrderNoteRepository, { findByOrderId: jest.fn().mockResolvedValue([]) }],
      [LabResultRepository, {
        findByOrderId: () => documents,
        create: (_: unknown, input: NewLabResultDocument) => {
          documents.push({
            id: reportId, lab_order_id: input.labOrderId, item_id: null,
            file_label: input.fileLabel, file_url: input.fileUrl, size_kb: input.sizeKb,
            uploaded_at: now, uploaded_by: input.uploadedBy, is_critical: false, review_state: 'UNREVIEWED',
          });
        },
      }],
      [GetActiveRoleMembershipUseCase, { execute: (sub: string) => ({ contextId: sub === staffId ? branchId : 'unrelated' }) }],
      [GetUserSummaryUseCase, { execute: jest.fn().mockResolvedValue({ id: patientId, firstName: 'Synthetic', lastName: null, phoneMasked: '***' }) }],
      [GetOrderPatientNamesUseCase, { execute: jest.fn().mockResolvedValue(new Map()) }],
      [GetCustodyEventsUseCase, { executeForOrders: jest.fn().mockResolvedValue(new Map()) }],
      [AuditService, { record: jest.fn() }],
      [OutboxService, outbox],
      [MEDIA_STORAGE, storage],
    ]);
    const mod = await Test.createTestingModule({
      controllers: [LabOrdersController],
      providers: [RecordResultUseCase, GetLabOrderUseCase, ListLabOrdersUseCase],
    })
      .useMocker((token) => mockers.get(token) ?? { execute: jest.fn() })
      .overrideInterceptor(IdempotencyInterceptor)
      .useValue({ intercept: (_: unknown, next: { handle: () => unknown }) => next.handle() })
      .compile();
    app = mod.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new ErrorEnvelopeFilter(new RequestContextService()));
    app.useGlobalGuards({
      canActivate(ctx) {
        const req = ctx.switchToHttp().getRequest();
        const actor = actors[req.get('x-test-actor')];
        if (!actor) throw new UnauthorizedException();
        req.user = { ...actor, roleMembershipId: 'synthetic', roleCode: actor.contextType, permissions: [] };
        return true;
      },
    });
    await app.init();
  });

  afterAll(async () => { await app?.close(); });

  it('uploads private PDF bytes, transitions the order, and signs the owning patient and assigned lab reads only', async () => {
    const server = request(app.getHttpServer());
    const path = '/v1/lab-orders/' + orderId;
    const submit = (actor: string) => server.post(path + '/results').set('x-test-actor', actor)
      .field('fileLabel', 'Synthetic report.pdf').field('sizeKb', '210')
      .attach('files', pdf, { filename: 'synthetic.pdf', contentType: 'application/pdf' });
    await submit('foreign-staff').expect(404);
    expect(storage.upload).not.toHaveBeenCalled();

    const uploaded = await submit('staff').expect(201);
    expect(uploaded.body.status).toBe('RESULTS_READY');
    expect(storage.upload).toHaveBeenCalledTimes(1);
    expect(storage.upload).toHaveBeenCalledWith(
      expect.objectContaining({ buffer: pdf, mimeType: 'application/pdf', sizeBytes: pdf.length }),
      { folder: `lab-results/${orderId}`, isPrivate: true },
    );
    expect(documents[0]).toMatchObject({ file_url: privateUrl, size_kb: Math.max(1, Math.round(pdf.length / 1024)) });
    expect(outbox.emit).toHaveBeenCalledWith(expect.anything(), 'LabResultReady', { labOrderId: orderId, patientId });

    await server.get(path).expect(401);
    await server.get(path).set('x-test-actor', 'stranger').expect(404);
    await server.get(path).set('x-test-actor', 'foreign-staff').expect(404);
    expect(storage.getSignedUrl).not.toHaveBeenCalled();

    for (const actor of ['owner', 'staff']) {
      const response = await server.get(path).set('x-test-actor', actor).expect(200);
      expect(response.body).toMatchObject({
        status: 'RESULTS_READY', labName: 'Synthetic Lab', results: [{ id: reportId, fileUrl: signedUrl }],
      });
    }
    const list = await server.get('/v1/lab-orders').set('x-test-actor', 'owner').expect(200);
    expect(list.body.orders).toMatchObject([{ id: orderId, labName: 'Synthetic Lab', results: [{ fileUrl: signedUrl }] }]);
    expect(storage.getSignedUrl).toHaveBeenCalledWith(privateUrl, 300);
  });
});
