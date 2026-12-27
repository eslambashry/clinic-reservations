import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DoctorPatientMedicalHistory, Prisma } from '@prisma/client';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { AuditService } from '../../audit/application/audit.service';
import { MedicalHistoryCrypto } from '../infrastructure/medical-history-crypto';

type Note = { title: string; notes: string };
type Scope = { doctor_id: string; patient_id: string; deleted_at: null };
type Action = 'create' | 'update' | 'delete' | 'read';
const PAGE = 20;

@Injectable()
export class DoctorPatientMedicalHistoryService {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MedicalHistoryCrypto) private readonly crypto: MedicalHistoryCrypto,
  ) {}

  private async scoped<T>(
    actor: AccessTokenPayload,
    patientId: string,
    run: (tx: Prisma.TransactionClient, scope: Scope) => Promise<T>,
  ): Promise<T> {
    if (actor.contextType !== 'DOCTOR') throw new ForbiddenError('ROLE_NOT_PERMITTED');
    this.crypto.ready();
    try {
      return await this.db.$transaction(async tx => {
        const membership = await tx.roleMembership.findFirst({
          where: { id: actor.roleMembershipId, user_id: actor.sub, context_type: 'DOCTOR', status: 'ACTIVE' },
          select: { id: true },
        });
        if (!membership) throw new ForbiddenError('ROLE_NOT_PERMITTED');
        // The data boundary, not the client's patient list, verifies the
        // current ownership and the actual confirmed care relationship.
        const appointment = await tx.appointment.findFirst({
          where: {
            patient_id: patientId,
            // A visit booked for someone else is no relationship with the
            // account holder: their record stays closed (File 12 Part 61).
            booked_for_name: null,
            status: { in: ['CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED'] },
            patient: { deleted_at: null, status: 'ACTIVE' },
            affiliation: { doctor: {
              user_id: actor.sub, status: 'VERIFIED', deleted_at: null,
              user: { deleted_at: null, status: 'ACTIVE' },
            } },
          },
          select: { affiliation: { select: { doctor_id: true } } },
        });
        if (!appointment) throw new NotFoundError('Patient', patientId);
        return run(tx, { doctor_id: appointment.affiliation.doctor_id, patient_id: patientId, deleted_at: null });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') this.conflict();
      throw error;
    }
  }

  private conflict(): never {
    throw new ConflictError('MEDICAL_HISTORY_CHANGED', 'تم تحديث السجل. حدّث الصفحة قبل إعادة المحاولة.');
  }

  private view(row: DoctorPatientMedicalHistory) {
    const { id, version, created_at, updated_at } = row;
    return { id, version, createdAt: created_at, updatedAt: updated_at, ...this.crypto.open(row, row.payload) };
  }

  private record(tx: Prisma.TransactionClient, actor: AccessTokenPayload, patientId: string, action: Action, resourceId: string) {
    return this.audit.record(tx, {
      actorUserId: actor.sub,
      actorRoleMembershipId: actor.roleMembershipId,
      subjectPatientId: patientId,
      action: `encounter_emr.doctor_medical_history.${action}`,
      resourceType: action === 'read' ? 'patient_medical_history' : 'doctor_medical_history_entry',
      resourceId,
    });
  }

  list(actor: AccessTokenPayload, patientId: string, cursor?: string) {
    return this.scoped(actor, patientId, async (tx, scope) => {
      // Validate cursor ownership separately; a removed entry stays a valid
      // page anchor without reappearing in the results.
      const anchor = cursor ? await tx.doctorPatientMedicalHistory.findFirst({
        where: { id: cursor, doctor_id: scope.doctor_id, patient_id: patientId },
        select: { id: true, created_at: true },
      }) : null;
      if (cursor && !anchor) throw new NotFoundError('MedicalHistory', cursor);
      const rows = await tx.doctorPatientMedicalHistory.findMany({
        where: {
          ...scope,
          ...(anchor && { OR: [
            { created_at: { lt: anchor.created_at } },
            { created_at: anchor.created_at, id: { lt: anchor.id } },
          ] }),
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: PAGE + 1,
      });
      const items = rows.slice(0, PAGE).map(row => this.view(row));
      await this.record(tx, actor, patientId, 'read', patientId);
      return { items, nextCursor: rows.length > PAGE ? items[PAGE - 1].id : null };
    });
  }

  create(actor: AccessTokenPayload, patientId: string, note: Note) {
    return this.scoped(actor, patientId, async (tx, scope) => {
      const identity = { id: randomUUID(), ...scope };
      const row = await tx.doctorPatientMedicalHistory.create({
        data: { ...identity, payload: this.crypto.seal(identity, note) },
      });
      await this.record(tx, actor, patientId, 'create', row.id);
      return this.view(row);
    });
  }

  update(actor: AccessTokenPayload, patientId: string, id: string, version: number, note: Note) {
    return this.scoped(actor, patientId, async (tx, scope) => {
      const where = { ...scope, id };
      const old = await tx.doctorPatientMedicalHistory.findFirst({ where, select: { version: true } });
      if (!old) throw new NotFoundError('MedicalHistory', id);
      if (old.version !== version) this.conflict();
      const result = await tx.doctorPatientMedicalHistory.updateMany({
        where: { ...where, version },
        data: { payload: this.crypto.seal({ ...scope, id }, note), version: { increment: 1 } },
      });
      if (result.count !== 1) this.conflict();
      const row = await tx.doctorPatientMedicalHistory.findFirstOrThrow({ where });
      await this.record(tx, actor, patientId, 'update', id);
      return this.view(row);
    });
  }

  remove(actor: AccessTokenPayload, patientId: string, id: string, version: number) {
    return this.scoped(actor, patientId, async (tx, scope) => {
      const where = { ...scope, id };
      const old = await tx.doctorPatientMedicalHistory.findFirst({ where, select: { version: true } });
      if (!old) throw new NotFoundError('MedicalHistory', id);
      if (old.version !== version) this.conflict();
      // Remove the clinical text from the live table; retain only an audit
      // tombstone and the stable pagination anchor. Backups are separate.
      const result = await tx.doctorPatientMedicalHistory.updateMany({
        where: { ...where, version },
        data: { payload: Buffer.alloc(0), deleted_at: new Date(), version: { increment: 1 } },
      });
      if (result.count !== 1) this.conflict();
      await this.record(tx, actor, patientId, 'delete', id);
    });
  }
}
