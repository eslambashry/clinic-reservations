import { Prisma } from '@prisma/client';
import { ForbiddenError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { CreateHoldUseCase } from './create-hold.use-case';

function buildTx() {
  return {} as any;
}

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('unique violation', { code: 'P2002', clientVersion: '5.22.0' });
}

describe('CreateHoldUseCase', () => {
  const actor = { sub: 'patient-1', roleMembershipId: 'membership-1', roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] } as any;
  const input = { doctorClinicAffiliationId: 'aff-1', slotId: 'slot-1', patientId: 'patient-1' };
  const slot = { id: 'slot-1', doctor_clinic_affiliation_id: 'aff-1', status: 'OPEN', start_at: new Date('2099-01-01T09:00:00Z') };

  function setup() {
    const tx = buildTx();
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const slots = { findById: jest.fn(), markHeld: jest.fn() };
    const holds = { create: jest.fn() };
    const audit = { record: jest.fn() };
    const outbox = { emit: jest.fn() };
    const affiliationBilling = { execute: jest.fn().mockResolvedValue({ consultFee: '500', currency: 'EGP' }) };
    const serviceFeeReader = { get: jest.fn().mockResolvedValue({ amount: '12.00', currency: 'EGP' }) };
    const useCase = new CreateHoldUseCase(
      prisma as any,
      slots as any,
      holds as any,
      audit as any,
      outbox as any,
      affiliationBilling as any,
      serviceFeeReader as any,
    );
    return { tx, prisma, slots, holds, audit, outbox, affiliationBilling, serviceFeeReader, useCase };
  }

  it('rejects a patientId that is not the caller, before touching the database', async () => {
    const { prisma, useCase } = setup();

    await expect(useCase.execute({ ...input, patientId: 'someone-else' }, actor)).rejects.toBeInstanceOf(ForbiddenError);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('404s when the slot does not exist or belongs to a different affiliation', async () => {
    const { slots, useCase } = setup();
    slots.findById.mockResolvedValue(null);

    await expect(useCase.execute(input, actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('404s when the slot belongs to a different affiliation than the one supplied', async () => {
    const { slots, useCase } = setup();
    slots.findById.mockResolvedValue({ ...slot, doctor_clinic_affiliation_id: 'other-aff' });

    await expect(useCase.execute(input, actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('409s with SLOT_ALREADY_BOOKED when the slot is no longer OPEN', async () => {
    const { slots, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    slots.markHeld.mockResolvedValue(false);

    await expect(useCase.execute(input, actor)).rejects.toMatchObject({ code: 'SLOT_ALREADY_BOOKED', httpStatus: 409 });
  });

  it('409s with SLOT_ALREADY_HELD when the hold insert violates the partial unique index', async () => {
    const { slots, holds, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    slots.markHeld.mockResolvedValue(true);
    holds.create.mockRejectedValue(uniqueViolation());

    await expect(useCase.execute(input, actor)).rejects.toMatchObject({ code: 'SLOT_ALREADY_HELD', httpStatus: 409 });
  });

  it('creates the hold, audits it, and emits AppointmentHeld in the same transaction', async () => {
    const { tx, slots, holds, audit, outbox, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    slots.markHeld.mockResolvedValue(true);
    holds.create.mockResolvedValue({ id: 'hold-1' });

    const result = await useCase.execute(input, actor);

    expect(result.holdId).toBe('hold-1');
    expect(result.slotId).toBe('slot-1');
    expect(result.status).toBe('HELD');
    expect(slots.markHeld).toHaveBeenCalledWith(tx, 'slot-1');
    expect(audit.record).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ actorUserId: 'patient-1', action: 'scheduling_appointments.appointment_hold.create', resourceId: 'hold-1' }),
    );
    expect(outbox.emit).toHaveBeenCalledWith(tx, 'AppointmentHeld', expect.objectContaining({ holdId: 'hold-1', slotId: 'slot-1' }));
  });

  it('snapshots the service fee on the hold and returns it with the (informational) consult fee', async () => {
    const { tx, slots, holds, affiliationBilling, serviceFeeReader, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    slots.markHeld.mockResolvedValue(true);
    holds.create.mockResolvedValue({ id: 'hold-1' });

    const result = await useCase.execute(input, actor);

    expect(affiliationBilling.execute).toHaveBeenCalledWith(tx, 'aff-1');
    expect(serviceFeeReader.get).toHaveBeenCalledWith(tx);
    expect(holds.create).toHaveBeenCalledWith(tx, expect.objectContaining({ slotId: 'slot-1', patientId: 'patient-1', serviceFee: '12.00' }));
    expect(result).toMatchObject({ fullAmount: '500.00', serviceFee: '12.00', currency: 'EGP' });
    expect(result).not.toHaveProperty('minPaymentAmount');
  });

  it('refuses a new hold on a paused affiliation without claiming the slot', async () => {
    const { slots, holds, affiliationBilling, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    affiliationBilling.execute.mockResolvedValue({ consultFee: '500', currency: 'EGP', affiliationStatus: 'PAUSED' });

    await expect(useCase.execute(input, actor)).rejects.toMatchObject({ code: 'AFFILIATION_PAUSED' });

    expect(slots.markHeld).not.toHaveBeenCalled();
    expect(holds.create).not.toHaveBeenCalled();
  });

  it('fails before claiming the slot when the SERVICE_FEE policy is not configured', async () => {
    const { slots, holds, serviceFeeReader, useCase } = setup();
    slots.findById.mockResolvedValue(slot);
    serviceFeeReader.get.mockRejectedValue(Object.assign(new Error('not configured'), { code: 'SERVICE_FEE_NOT_CONFIGURED' }));

    await expect(useCase.execute(input, actor)).rejects.toMatchObject({ code: 'SERVICE_FEE_NOT_CONFIGURED' });
    expect(slots.markHeld).not.toHaveBeenCalled();
    expect(holds.create).not.toHaveBeenCalled();
  });

  describe('started slots (LR-015)', () => {
    afterEach(() => jest.useRealTimers());

    it.each([
      ['exactly at start', '2026-10-03T09:00:00.000Z'],
      ['an hour after start', '2026-10-03T10:00:00.000Z'],
    ])('422s (SLOT_ALREADY_STARTED) %s and never claims the slot', async (_label, now) => {
      jest.useFakeTimers().setSystemTime(new Date(now));
      const { slots, useCase } = setup();
      slots.findById.mockResolvedValue({ ...slot, start_at: new Date('2026-10-03T09:00:00.000Z') });

      await expect(useCase.execute(input, actor)).rejects.toMatchObject({ code: 'SLOT_ALREADY_STARTED', httpStatus: 422 });
      expect(slots.markHeld).not.toHaveBeenCalled();
    });
  });

  describe('booking for someone else (File 12 Part 61)', () => {
    const original = process.env.GUEST_BOOKINGS_ENABLED;
    afterEach(() => {
      if (original === undefined) delete process.env.GUEST_BOOKINGS_ENABLED;
      else process.env.GUEST_BOOKINGS_ENABLED = original;
    });
    const bookedFor = { fullName: 'فاطمة أحمد', phone: '+201001234567', residence: { governorate: 'DAK', city: 'ميت غمر', area: 'دنديط' } };

    function ready() {
      const ctx = setup();
      ctx.slots.findById.mockResolvedValue(slot);
      ctx.slots.markHeld.mockResolvedValue(true);
      ctx.holds.create.mockResolvedValue({ id: 'hold-1' });
      return ctx;
    }

    it('stores the person on the hold while the account holder stays its owner', async () => {
      process.env.GUEST_BOOKINGS_ENABLED = 'true';
      const { tx, holds, outbox, useCase } = ready();
      await useCase.execute({ ...input, bookedFor }, actor);

      expect(holds.create).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          patientId: 'patient-1',
          bookedFor: {
            booked_for_name: 'فاطمة أحمد',
            booked_for_phone: '+201001234567',
            booked_for_governorate: 'DAK',
            booked_for_city: 'ميت غمر',
            booked_for_area: 'دنديط',
          },
        }),
      );
      expect(JSON.stringify(outbox.emit.mock.calls)).not.toContain('فاطمة');
    });

    it('rejects guest booking by default before reserving a slot', async () => {
      delete process.env.GUEST_BOOKINGS_ENABLED;
      const { slots, holds, useCase } = ready();
      await expect(useCase.execute({ ...input, bookedFor }, actor)).rejects.toMatchObject({ code: 'GUEST_BOOKINGS_DISABLED' });
      expect(slots.markHeld).not.toHaveBeenCalled();
      expect(holds.create).not.toHaveBeenCalled();
    });

    it('writes nothing about another person for an own booking', async () => {
      const { holds, useCase } = ready();
      await useCase.execute(input, actor);
      expect(holds.create.mock.calls[0][1]).not.toHaveProperty('bookedFor');
    });

    it('still refuses another account as the owner', async () => {
      const { useCase } = ready();
      await expect(useCase.execute({ ...input, patientId: 'someone-else', bookedFor }, actor)).rejects.toMatchObject({ code: 'RESOURCE_NOT_OWNED' });
    });
  });
});
