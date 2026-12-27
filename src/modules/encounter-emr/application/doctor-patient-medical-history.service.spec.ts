import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../../shared/config/configuration';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { AuditService } from '../../audit/application/audit.service';
import { MedicalHistoryCrypto } from '../infrastructure/medical-history-crypto';
import { DoctorPatientMedicalHistoryService } from './doctor-patient-medical-history.service';

const doctor = { sub: 'doctor-account', contextType: 'DOCTOR', roleMembershipId: 'role' } as AccessTokenPayload;
const patient = 'synthetic-patient';
const identity = { doctor_id: 'doctor-profile', patient_id: patient, id: 'entry' };
const note = { title: 'Synthetic title', notes: 'اختبار اصطناعي فقط' };
const date = new Date('2026-12-01T10:00:00Z');
const key = Buffer.alloc(32, 17).toString('base64');

function setup(enabled = true, encryptionKey: string | null = key) {
  const crypto = new MedicalHistoryCrypto(new ConfigService<AppConfig>({ medicalHistory: { enabled, encryptionKey } }));
  const notes = {
    create: jest.fn(), findFirst: jest.fn(), findFirstOrThrow: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(),
  };
  const tx = {
    roleMembership: { findFirst: jest.fn().mockResolvedValue({ id: doctor.roleMembershipId }) },
    appointment: { findFirst: jest.fn().mockResolvedValue({ affiliation: { doctor_id: identity.doctor_id } }) },
    doctorPatientMedicalHistory: notes,
  };
  const db = { $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)) };
  const audit = { record: jest.fn() };
  const service = new DoctorPatientMedicalHistoryService(db as unknown as PrismaService, audit as unknown as AuditService, crypto);
  return { service, tx, db, notes, crypto, audit };
}

describe('Doctor medical history care boundary', () => {
  it.each(['PATIENT', 'CLINIC_STAFF', 'ADMIN', 'PHARMACY_STAFF', 'LAB_STAFF'] as const)('blocks %s before database access', async contextType => {
    const { service, db } = setup();
    await expect(service.list({ ...doctor, contextType }, patient)).rejects.toMatchObject({ httpStatus: 403 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([[false, key], [true, null], [true, 'wrong']])('fails closed if release settings are incomplete', async (enabled, candidate) => {
    const { service, db } = setup(enabled, candidate);
    await expect(service.list(doctor, patient)).rejects.toMatchObject({ status: 503 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('blocks revoked or mismatched doctor membership before reading patient data', async () => {
    const { service, tx, notes } = setup();
    tx.roleMembership.findFirst.mockResolvedValue(null);
    await expect(service.list(doctor, patient)).rejects.toMatchObject({ httpStatus: 403 });
    expect(tx.roleMembership.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: doctor.roleMembershipId, user_id: doctor.sub, context_type: 'DOCTOR', status: 'ACTIVE' },
    }));
    expect(tx.appointment.findFirst).not.toHaveBeenCalled();
    expect(notes.findMany).not.toHaveBeenCalled();
  });

  it('uses confirmed care only; every CRUD operation fails for an unknown patient or different doctor', async () => {
    const { service, tx, notes, db } = setup();
    tx.appointment.findFirst.mockResolvedValue(null);
    await expect(service.list(doctor, patient)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(service.create(doctor, patient, note)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(service.update(doctor, patient, identity.id, 1, note)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(service.remove(doctor, patient, identity.id, 1)).rejects.toMatchObject({ httpStatus: 404 });
    expect(tx.appointment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      patient_id: patient, booked_for_name: null, status: { in: ['CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED'] },
      patient: { deleted_at: null, status: 'ACTIVE' }, affiliation: { doctor: {
        user_id: doctor.sub, status: 'VERIFIED', deleted_at: null, user: { deleted_at: null, status: 'ACTIVE' },
      } },
    } }));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    expect(notes.findFirst).not.toHaveBeenCalled();
    expect(notes.create).not.toHaveBeenCalled();
  });

  it('encrypts both fields; audits metadata without clinical text', async () => {
    const { service, tx, notes, audit } = setup();
    notes.create.mockImplementation(({ data }) => ({ ...data, created_at: date, updated_at: date, version: 1 }));
    const result = await service.create(doctor, patient, note);
    expect(result).toEqual({ ...note, id: expect.any(String), version: 1, createdAt: date, updatedAt: date });
    const { data } = notes.create.mock.calls[0][0];
    expect(Object.keys(data).sort()).toEqual(['deleted_at', 'doctor_id', 'id', 'patient_id', 'payload']);
    expect(data.payload.includes(Buffer.from(note.title))).toBe(false);
    expect(data.payload.includes(Buffer.from(note.notes))).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(tx, {
      actorUserId: doctor.sub, actorRoleMembershipId: doctor.roleMembershipId, subjectPatientId: patient,
      action: 'encounter_emr.doctor_medical_history.create', resourceType: 'doctor_medical_history_entry',
      resourceId: result.id,
    });
  });

  it('returns the 20 first matching entries and a next cursor; ignores other doctors and tombstones', async () => {
    const { service, notes, crypto } = setup();
    const rows = Array.from({ length: 21 }, (_, i) => {
      const row = { ...identity, id: `entry-${i}`, created_at: date, updated_at: date, version: 1 };
      return { ...row, payload: crypto.seal(row, note) };
    });
    notes.findMany.mockResolvedValue(rows);
    const page = await service.list(doctor, patient);
    expect(page.items).toHaveLength(20);
    expect(page.nextCursor).toBe(rows[19].id);
    expect(notes.findMany).toHaveBeenCalledWith({
      where: { doctor_id: identity.doctor_id, patient_id: patient, deleted_at: null },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 21,
    });
  });

  it('refuses a missing or foreign pagination cursor and note ID', async () => {
    const { service, notes } = setup();
    notes.findFirst.mockResolvedValue(null);
    await expect(service.list(doctor, patient, 'foreign')).rejects.toMatchObject({ httpStatus: 404 });
    await expect(service.update(doctor, patient, 'foreign', 1, note)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(service.remove(doctor, patient, 'foreign', 1)).rejects.toMatchObject({ httpStatus: 404 });
    expect(notes.findMany).not.toHaveBeenCalled();
    expect(notes.updateMany).not.toHaveBeenCalled();
  });

  it('edits only the current version within doctor/patient scope', async () => {
    const { service, notes, crypto } = setup();
    notes.findFirst.mockResolvedValue({ version: 4 });
    notes.updateMany.mockResolvedValue({ count: 1 });
    const changed = { title: 'New synthetic title', notes: note.notes };
    notes.findFirstOrThrow.mockResolvedValue({
      ...identity, created_at: date, updated_at: date, version: 5, payload: crypto.seal(identity, changed),
    });
    await expect(service.update(doctor, patient, identity.id, 4, changed)).resolves.toMatchObject({ ...changed, version: 5 });
    expect(notes.updateMany).toHaveBeenCalledWith({
      where: { ...identity, deleted_at: null, version: 4 },
      data: { payload: expect.any(Buffer), version: { increment: 1 } },
    });
    await expect(service.update(doctor, patient, identity.id, 3, changed)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('returns conflict on concurrent edit and records no deletion audit', async () => {
    const { service, notes, audit } = setup();
    notes.findFirst.mockResolvedValue({ version: 2 });
    notes.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.remove(doctor, patient, identity.id, 2)).rejects.toMatchObject({ httpStatus: 409 });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('deletes clinical bytes and records a tombstone with no notes', async () => {
    const { service, notes, tx, audit } = setup();
    notes.findFirst.mockResolvedValue({ version: 2 });
    notes.updateMany.mockResolvedValue({ count: 1 });
    await expect(service.remove(doctor, patient, identity.id, 2)).resolves.toBeUndefined();
    expect(notes.updateMany).toHaveBeenCalledWith({
      where: { ...identity, deleted_at: null, version: 2 },
      data: { payload: Buffer.alloc(0), deleted_at: expect.any(Date), version: { increment: 1 } },
    });
    expect(audit.record).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'encounter_emr.doctor_medical_history.delete' }));
  });

  it('maps a serializable transaction conflict to refreshing the record instead of overwriting', async () => {
    const { service, db } = setup();
    db.$transaction.mockImplementation(() => Promise.reject(new Prisma.PrismaClientKnownRequestError('transaction conflict', { code: 'P2034', clientVersion: 'test' })));
    await expect(service.remove(doctor, patient, identity.id, 2)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('uses fresh IVs and refuses ciphertext reused under another row or modified in storage', () => {
    const { crypto } = setup();
    const blob = crypto.seal(identity, note);
    expect(crypto.seal(identity, note)).not.toEqual(blob);
    expect(crypto.open(identity, blob)).toEqual(note);
    expect(() => crypto.open({ ...identity, patient_id: 'different' }, blob)).toThrow();
    blob[blob.length - 1] ^= 1;
    expect(() => crypto.open(identity, blob)).toThrow();
  });
});
