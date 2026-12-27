import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { ProcessPendingRefundsUseCase } from '../src/modules/payments/application/process-pending-refunds.use-case';
import { KASHIER_GATEWAY, PAYMENT_GATEWAY } from '../src/modules/payments/application/ports/payment-gateway.port';
import { ExpireHoldsUseCase } from '../src/modules/scheduling-appointments/application/expire-holds.use-case';
import { ReconcilePaymobPaymentsUseCase } from '../src/modules/scheduling-appointments/application/reconcile-paymob-payments.use-case';
import { PrismaService } from '../src/shared/kernel/prisma/prisma.service';

/** Stands in for the hosted-page gateway: remembers what it was asked to collect. No real transaction is made. */
class FakeGateway {
  readonly sessions = new Map<string, { cents: number; state: 'PENDING' | 'PAID' | 'FAILED'; transactionId: string }>();
  readonly refunded: string[] = [];

  async initiateCardPayment(input: { merchantReference: string; amount: string }) {
    this.sessions.set(input.merchantReference, { cents: Math.round(Number(input.amount) * 100), state: 'PENDING', transactionId: randomUUID() });
    return { gatewayReference: input.merchantReference, redirectUrl: `https://gateway.test/${input.merchantReference}` };
  }

  initiateMobileWalletPayment(input: { merchantReference: string; amount: string }) {
    return this.initiateCardPayment(input);
  }

  verifyWebhookSignature(_body: Record<string, unknown>, hmac?: string) {
    return hmac === 'valid';
  }

  parseWebhookEvent(body: Record<string, unknown>) {
    return this.event(body.reference as string);
  }

  async queryTransaction(reference: string) {
    const session = this.sessions.get(reference);
    if (!session) return { status: 'NOT_FOUND' as const };
    if (session.state === 'PENDING') return { status: 'PENDING' as const };
    return { status: session.state, event: this.event(reference), rawBody: { reference } };
  }

  async refund(reference: string) {
    this.refunded.push(reference);
    return { gatewayRefundReference: `refund-${reference}` };
  }

  private event(reference: string) {
    const session = this.sessions.get(reference)!;
    return {
      gatewayReference: reference,
      gatewayTransactionId: session.transactionId,
      idempotencyKey: `${session.transactionId}:${session.state}`,
      success: session.state === 'PAID',
      amountCents: session.cents,
      currency: 'EGP',
    };
  }
}

/**
 * File 12 Part 60: the online payment of a booking over HTTP against a real
 * Postgres, including the ways it goes wrong. What must always hold: money that
 * was taken ends as a booking or a refund, and a time nobody holds is offered again.
 */
describe('Online payment of a booking (e2e)', () => {
  const gateway = new FakeGateway();
  const suffix = randomUUID().slice(0, 7);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let doctorId: string;
  let branchId: string;
  let affiliationId: string;
  let doctorUserId: string;
  let patientId: string;
  let doctorToken: string;
  let patientToken: string;
  let otherPatientToken: string;
  let nextHour = 0;
  const userIds: string[] = [];
  const specialtyCode = randomUUID();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PAYMENT_GATEWAY)
      .useValue(gateway)
      .overrideProvider(KASHIER_GATEWAY)
      .useValue(gateway)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);

    const account = async (index: number, role: 'PATIENT' | 'DOCTOR') => {
      const user = await prisma.user.create({ data: { phone: `+2013${suffix}${index}`, first_name: 'E2E', last_name: role } });
      userIds.push(user.id);
      const membership = await prisma.roleMembership.create({ data: { user_id: user.id, role_code: role, context_type: role } });
      const token = jwt.sign({ sub: user.id, roleMembershipId: membership.id, roleCode: role, contextType: role, permissions: [] });
      return { id: user.id, token };
    };
    ({ id: patientId, token: patientToken } = await account(0, 'PATIENT'));
    ({ token: otherPatientToken } = await account(1, 'PATIENT'));
    ({ id: doctorUserId, token: doctorToken } = await account(2, 'DOCTOR'));

    await prisma.specialty.create({ data: { code: specialtyCode, name_ar: 'تخصص' } });
    const clinic = await prisma.clinic.create({ data: { legal_name: `E2E Pay ${suffix}`, brand_name: `E2E Pay ${suffix}`, status: 'VERIFIED' } });
    const address = await prisma.address.create({ data: { line1: 'Test St', city: 'Cairo', region_code: 'CAI', country_code: 'EG' } });
    const branch = await prisma.clinicBranch.create({
      data: { clinic_id: clinic.id, address_id: address.id, phone: '+201', iana_timezone: 'Africa/Cairo', status: 'VERIFIED' },
    });
    branchId = branch.id;
    const doctor = await prisma.doctor.create({
      data: { user_id: doctorUserId, specialty_code: specialtyCode, license_number: `PAY-${suffix}`, status: 'VERIFIED' },
    });
    doctorId = doctor.id;
    const affiliation = await prisma.doctorClinicAffiliation.create({
      data: { doctor_id: doctorId, clinic_branch_id: branchId, consult_fee: '100.00', currency: 'EGP' },
    });
    affiliationId = affiliation.id;
    if (!(await prisma.policyConfig.findFirst({ where: { policy_type: 'SERVICE_FEE', region_code: 'EG' } }))) {
      await prisma.policyConfig.create({ data: { region_code: 'EG', policy_type: 'SERVICE_FEE', value: { amount: '15.00' } } });
    }
  }, 60000);

  // Everything hangs off the three users and the clinic made above.
  afterAll(async () => {
    const intents = (await prisma.paymentIntent.findMany({ where: { payer_user_id: patientId }, select: { id: true } })).map((row) => row.id);
    await prisma.webhookEvent.deleteMany({ where: { OR: [...gateway.sessions.keys()].map((reference) => ({ payload: { path: ['reference'], equals: reference } })) } });
    for (const key of ['patientId', 'payerUserId', 'doctorUserId']) {
      await prisma.outboxEvent.deleteMany({ where: { OR: userIds.map((id) => ({ payload: { path: [key], equals: id } })) } });
    }
    await prisma.appointment.updateMany({ where: { patient_id: patientId }, data: { rescheduled_from_appointment_id: null } });
    await prisma.appointmentHold.deleteMany({ where: { patient_id: patientId } });
    await prisma.appointment.deleteMany({ where: { patient_id: patientId } });
    await prisma.refund.deleteMany({ where: { payment_intent_id: { in: intents } } });
    await prisma.paymentAttempt.deleteMany({ where: { payment_intent_id: { in: intents } } });
    await prisma.paymentIntent.deleteMany({ where: { id: { in: intents } } });
    await prisma.appointmentSlot.deleteMany({ where: { doctor_clinic_affiliation_id: affiliationId } });
    await prisma.auditLog.deleteMany({ where: { actor_user_id: { in: userIds } } });
    await prisma.doctorClinicAffiliation.delete({ where: { id: affiliationId } });
    await prisma.doctor.delete({ where: { id: doctorId } });
    const branch = await prisma.clinicBranch.delete({ where: { id: branchId } });
    await prisma.clinic.delete({ where: { id: branch.clinic_id } });
    await prisma.address.delete({ where: { id: branch.address_id } });
    await prisma.specialty.delete({ where: { code: specialtyCode } });
    await prisma.roleMembership.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  }, 30000);

  const post = (path: string, token: string, body: object = {}) =>
    request(app.getHttpServer()).post(`/v1${path}`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', randomUUID()).send(body);
  const get = (path: string, token: string) => request(app.getHttpServer()).get(`/v1${path}`).set('Authorization', `Bearer ${token}`);

  const newSlot = async () => {
    const visitNumber = ++nextHour;
    const start = new Date(Date.now() + 48 * 3600_000 + visitNumber * 3600_000);
    const slot = await prisma.appointmentSlot.create({
      data: { doctor_clinic_affiliation_id: affiliationId, start_at: start, end_at: new Date(start.getTime() + 1800_000), visit_number: visitNumber },
    });
    return slot.id;
  };
  /** What the doctor's calendar and the patient's booking page both read. */
  const isOffered = async (slotId: string) => {
    const res = await get(`/doctors/${doctorId}/slots?clinicBranchId=${branchId}`, doctorToken).expect(200);
    return res.body.data.slots.some((slot: { slotId: string }) => slot.slotId === slotId);
  };
  const hold = async (slotId: string): Promise<string> => {
    const res = await post('/appointments/hold', patientToken, { doctorClinicAffiliationId: affiliationId, slotId, patientId }).expect(201);
    return res.body.data.holdId;
  };
  const payRequest = (holdId: string, method: 'CARD' | 'MOBILE_WALLET' = 'CARD') =>
    post(`/appointments/${holdId}/payments`, patientToken, {
      method,
      customer: { phone: '+201012345678' },
      ...(method === 'CARD'
        ? { billingData: { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com' } }
        : { walletMobileNumber: '01012345678' }),
    });
  /** Opens a gateway session and returns its reference. */
  const startPayment = async (holdId: string, method?: 'CARD' | 'MOBILE_WALLET') => {
    const res = await payRequest(holdId, method);
    expect([200, 201]).toContain(res.status);
    return [...gateway.sessions.keys()].at(-1)!;
  };
  const settle = (reference: string, state: 'PAID' | 'FAILED') => {
    gateway.sessions.get(reference)!.state = state;
  };
  const webhook = (reference: string, hmac = 'valid') =>
    request(app.getHttpServer()).post(`/v1/webhooks/payments/paymob?hmac=${hmac}`).send({ reference });
  const status = async (holdId: string) => (await get(`/appointments/${holdId}/payments`, patientToken).expect(200)).body.data;
  /** The hold ran out and the worker's sweep has been past it. */
  const expire = async (holdId: string) => {
    await prisma.appointmentHold.update({ where: { id: holdId }, data: { expires_at: new Date(Date.now() - 1000) } });
    await app.get(ExpireHoldsUseCase).execute();
  };
  const outbox = (eventType: string, appointmentId: string) =>
    prisma.outboxEvent.count({ where: { event_name: eventType, payload: { path: ['appointmentId'], equals: appointmentId } } });

  it('paid: confirmed and the doctor told; cancelled by the doctor: the time is offered again and the fee goes back once', async () => {
    const slotId = await newSlot();
    expect(await isOffered(slotId)).toBe(true);
    const holdId = await hold(slotId);
    expect(await isOffered(slotId)).toBe(false);

    const reference = await startPayment(holdId);
    expect((await status(holdId)).status).toBe('PENDING');
    settle(reference, 'PAID');

    await webhook(reference, 'forged');
    expect((await status(holdId)).status).toBe('PENDING');

    await webhook(reference);
    await webhook(reference);
    const paid = await status(holdId);
    expect(paid.status).toBe('CONFIRMED');
    expect(await outbox('NewAppointmentBookedForDoctor', paid.appointmentId)).toBe(1);
    expect(await isOffered(slotId)).toBe(false);

    await post(`/doctors/me/appointments/${paid.appointmentId}/cancel`, doctorToken, { reason: 'PROVIDER_REQUEST', note: 'سفر' }).expect(201);
    expect(await isOffered(slotId)).toBe(true);
    const details = async () => (await get(`/appointments/${paid.appointmentId}`, patientToken).expect(200)).body.data;
    expect(await details()).toMatchObject({ status: 'CANCELLED', payment: { refundStatus: 'PENDING', refundAmount: '15.00' } });

    await app.get(ProcessPendingRefundsUseCase).execute();
    await app.get(ProcessPendingRefundsUseCase).execute();
    expect(gateway.refunded.filter((item) => item === reference)).toHaveLength(1);
    expect(await details()).toMatchObject({ payment: { refundStatus: 'COMPLETED' } });
  });

  it('moved by the doctor: the old time is offered again, the new one is not, and the patient is told', async () => {
    const [oldSlot, newSlotId] = [await newSlot(), await newSlot()];
    const holdId = await hold(oldSlot);
    const reference = await startPayment(holdId);
    settle(reference, 'PAID');
    await webhook(reference);
    const { appointmentId } = await status(holdId);

    const res = await post(`/doctors/me/appointments/${appointmentId}/reschedule`, doctorToken, { newSlotId });
    expect([200, 201]).toContain(res.status);
    expect(await isOffered(oldSlot)).toBe(true);
    expect(await isOffered(newSlotId)).toBe(false);
    expect(await outbox('AppointmentRescheduledForPatient', res.body.data.newAppointmentId ?? res.body.data.appointmentId)).toBe(1);
  });

  it('declined: the same hold can be paid again with the other method', async () => {
    const holdId = await hold(await newSlot());
    const declined = await startPayment(holdId, 'CARD');
    settle(declined, 'FAILED');
    await webhook(declined);
    expect((await status(holdId)).status).toBe('FAILED');

    const second = await startPayment(holdId, 'MOBILE_WALLET');
    expect(second).not.toBe(declined);
    expect((await status(holdId)).status).toBe('PENDING');
    settle(second, 'PAID');
    await webhook(second);
    expect((await status(holdId)).status).toBe('CONFIRMED');
    const intent = await prisma.paymentIntent.findFirstOrThrow({ where: { payment_attempts: { some: { id: second } } } });
    expect(intent).toMatchObject({ method: 'MOBILE_WALLET', status: 'CAPTURED' });
  });

  it('webhook lost while the hold is valid: asking the gateway confirms the booking', async () => {
    const holdId = await hold(await newSlot());
    settle(await startPayment(holdId), 'PAID');
    expect((await status(holdId)).status).toBe('PENDING');

    const res = await post(`/appointments/${holdId}/payments/check`, patientToken).expect(200);
    expect(res.body.data.status).toBe('CONFIRMED');
  });

  it('a second payment is refused when the first one already collected the money', async () => {
    const holdId = await hold(await newSlot());
    settle(await startPayment(holdId), 'PAID');
    const sessions = gateway.sessions.size;

    const res = await payRequest(holdId).expect(409);
    expect(res.body.error.code).toBe('PAYMENT_ALREADY_RECEIVED');
    expect(gateway.sessions.size).toBe(sessions);
    expect((await status(holdId)).status).toBe('CONFIRMED');
  });

  it('webhook lost and the hold expired: the time is offered again and reconciliation sends the money back', async () => {
    const slotId = await newSlot();
    const holdId = await hold(slotId);
    const reference = await startPayment(holdId);
    settle(reference, 'PAID');
    await expire(holdId);
    expect(await isOffered(slotId)).toBe(true);
    expect((await status(holdId)).status).toBe('EXPIRED');

    await prisma.paymentIntent.updateMany({
      where: { payment_attempts: { some: { id: reference } } },
      data: { created_at: new Date(Date.now() - 20 * 60_000) },
    });
    await app.get(ReconcilePaymobPaymentsUseCase).execute();
    expect((await status(holdId)).status).toBe('REFUND_PENDING');
    await app.get(ProcessPendingRefundsUseCase).execute();
    expect((await status(holdId)).status).toBe('REFUNDED');
    expect(gateway.refunded.filter((item) => item === reference)).toHaveLength(1);

    // The late webhook of the same transaction changes nothing.
    await webhook(reference);
    await app.get(ProcessPendingRefundsUseCase).execute();
    expect(gateway.refunded.filter((item) => item === reference)).toHaveLength(1);
  });

  it('booked for someone else: the person stays on the visit through payment and a move, and only the right eyes see them (File 12 Part 61)', async () => {
    const bookedFor = { fullName: 'فاطمة أحمد', phone: '+201012345679', residence: { governorate: 'DAK', city: 'ميت غمر', area: 'دنديط' } };
    const [slotId, newSlotId] = [await newSlot(), await newSlot()];
    const body = { doctorClinicAffiliationId: affiliationId, slotId, patientId };
    await post('/appointments/hold', patientToken, { ...body, bookedFor: { ...bookedFor, residence: { governorate: 'DAK' } } }).expect(400);
    const prior = process.env.GUEST_BOOKINGS_ENABLED;
    delete process.env.GUEST_BOOKINGS_ENABLED;
    expect((await get('/appointments/capabilities', patientToken).expect(200)).body.data.guestBookingsEnabled).toBe(false);
    await post('/appointments/hold', patientToken, { ...body, bookedFor }).expect(422);
    expect((await prisma.appointmentSlot.findUniqueOrThrow({ where: { id: slotId } })).status).toBe('OPEN');
    process.env.GUEST_BOOKINGS_ENABLED = 'true';
    expect((await get('/appointments/capabilities', patientToken).expect(200)).body.data.guestBookingsEnabled).toBe(true);
    const held = await post('/appointments/hold', patientToken, { ...body, bookedFor }).expect(201);
    if (prior === undefined) delete process.env.GUEST_BOOKINGS_ENABLED;
    else process.env.GUEST_BOOKINGS_ENABLED = prior;
    const holdId = held.body.data.holdId;
    const reference = await startPayment(holdId);
    settle(reference, 'PAID');
    await webhook(reference);
    const { appointmentId } = await status(holdId);

    await get(`/doctors/me/appointments/${appointmentId}`, doctorToken).expect(404);
    const legacy = await get('/doctors/me/appointments', doctorToken).expect(200);
    expect(legacy.body.data.items.some((row: any) => row.id === appointmentId || row.appointmentId === appointmentId)).toBe(false);
    const doctorView = async (id: string) => (await get(`/doctors/me/appointments/${id}`, doctorToken).set('X-Sehtin-Guest-Visit-Protocol', '1').expect(200)).body.data;
    expect(await doctorView(appointmentId)).toMatchObject({ patientId, bookedFor, patientResidence: null });
    // File 12 Part 62: patient and doctor see the number of the slot; a move takes the new slot's.
    const numberOf = async (id: string) => (await prisma.appointmentSlot.findUniqueOrThrow({ where: { id } })).visit_number;
    const visitNumber = await numberOf(slotId);
    expect(visitNumber).toEqual(expect.any(Number));
    expect(await doctorView(appointmentId)).toMatchObject({ visitNumber });
    expect((await get(`/appointments/${appointmentId}`, patientToken).expect(200)).body.data.visitNumber).toBe(visitNumber);
    expect((await get(`/appointments/${appointmentId}`, patientToken).expect(200)).body.data.bookedFor).toEqual(bookedFor);
    await get(`/appointments/${appointmentId}`, otherPatientToken).expect(404);

    await post(`/doctors/me/appointments/${appointmentId}/reschedule`, doctorToken, { newSlotId }).expect(404);
    const moved = await post(`/doctors/me/appointments/${appointmentId}/reschedule`, doctorToken, { newSlotId }).set('X-Sehtin-Guest-Visit-Protocol', '1');
    expect([200, 201]).toContain(moved.status);
    expect(moved.body.data.visitNumber).toBe(await numberOf(newSlotId));
    expect(await doctorView(moved.body.data.appointmentId)).toMatchObject({ bookedFor, visitNumber: await numberOf(newSlotId) });
    expect(await doctorView(appointmentId)).toMatchObject({ visitNumber: null });
  });

  it("own booking: the doctor sees the residence from the patient's profile", async () => {
    const residence = { governorate: 'GIZ', city: 'العياط', area: null };
    const saved = await request(app.getHttpServer())
      .patch('/v1/auth/me')
      .set('Authorization', `Bearer ${patientToken}`)
      .send({ residence: { governorate: 'GIZ', city: '  العياط ' } })
      .expect(200);
    expect(saved.body.data).toMatchObject({ displayName: 'E2E PATIENT', residence });

    const holdId = await hold(await newSlot());
    const reference = await startPayment(holdId);
    settle(reference, 'PAID');
    await webhook(reference);
    const { appointmentId } = await status(holdId);
    const res = await get(`/doctors/me/appointments/${appointmentId}`, doctorToken).expect(200);
    expect(res.body.data).toMatchObject({ patientResidence: residence, bookedFor: null });
  });

  it("never shows a patient another patient's payment", async () => {
    const holdId = await hold(await newSlot());
    await startPayment(holdId);
    for (const res of [
      await get(`/appointments/${holdId}/payments`, otherPatientToken),
      await post(`/appointments/${holdId}/payments/check`, otherPatientToken),
    ]) {
      expect([403, 404]).toContain(res.status);
      expect(res.body.data?.status).toBeUndefined();
    }
  });
});
