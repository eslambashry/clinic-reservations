import { OptimisticLockError } from '../../../shared/kernel/prisma/optimistic-lock';
import { ProcessPaymentWebhookUseCase } from './process-payment-webhook.use-case';

function buildTx() {
  return {} as any;
}

describe('ProcessPaymentWebhookUseCase', () => {
  const rawBody = { obj: { id: 999 } };
  const hmac = 'valid-hmac';

  const appointmentPayment = {
    paymentAttemptId: 'attempt-1',
    attemptStatus: 'INITIATED' as const,
    paymentIntentId: 'intent-1',
    payerUserId: 'patient-1',
    payableType: 'APPOINTMENT' as const,
    payableId: 'appointment-1',
    intentStatus: 'CREATED' as const,
    method: 'CARD' as const,
    amount: '200.00',
    currency: 'EGP',
  };

  const paidAttempt = { id: 'attempt-1', gatewayTransactionId: '999' };

  const walletTopUpPayment = {
    ...appointmentPayment,
    payableType: 'WALLET_TOPUP' as const,
    payableId: 'wallet-tx-1',
  };

  const activeHold = { id: 'hold-1', slot_id: 'slot-1', version: 1, status: 'ACTIVE', expires_at: new Date(Date.now() + 60_000), rescheduled_from_appointment_id: null };
  const slot = { id: 'slot-1', doctor_clinic_affiliation_id: 'aff-1', visit_number: 7 };
  const billing = { consultFee: '200.00', currency: 'EGP', doctorId: 'doctor-1', doctorUserId: 'doctor-user-1', clinicBranchId: 'branch-1' };

  function setup() {
    const tx = buildTx();
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const webhookEvents = { tryRecordFirstDelivery: jest.fn().mockResolvedValue(true) };
    const gateway = {
      verifyWebhookSignature: jest.fn().mockReturnValue(true),
      parseWebhookEvent: jest.fn().mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: true, amountCents: 20000, currency: 'EGP' }),
    };
    const kashier = {
      verifyWebhookSignature: jest.fn().mockReturnValue(true),
      parseWebhookEvent: jest.fn().mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: 'TX-1', idempotencyKey: 'kashier:TX-1:SUCCESS', success: true, amountCents: 20000, currency: 'EGP' }),
    };
    const onlineGateways = { get: jest.fn((provider: string) => (provider === 'kashier' ? kashier : gateway)) };
    const fawryGateway = {
      verifyWebhookSignature: jest.fn().mockReturnValue(true),
      parseWebhookEvent: jest.fn().mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: 'fawry-999', success: true }),
    };
    const findPayment = { execute: jest.fn() };
    const captureOnlinePayment = { execute: jest.fn() };
    const markFailed = { execute: jest.fn() };
    const handleLatePayment = { execute: jest.fn() };
    const processWalletTopUp = { execute: jest.fn() };
    const holds = { findByPaymentIntentId: jest.fn(), markConverted: jest.fn() };
    const slots = { findById: jest.fn(), markBooked: jest.fn() };
    const appointments = { create: jest.fn() };
    const affiliationBilling = { execute: jest.fn() };
    const audit = { record: jest.fn() };
    const outbox = { emit: jest.fn() };
    const assistantUserIds = { execute: jest.fn().mockResolvedValue(['assistant-1', 'assistant-2']) };

    const useCase = new ProcessPaymentWebhookUseCase(
      prisma as any,
      webhookEvents as any,
      onlineGateways as any,
      fawryGateway as any,
      findPayment as any,
      captureOnlinePayment as any,
      markFailed as any,
      handleLatePayment as any,
      processWalletTopUp as any,
      holds as any,
      slots as any,
      appointments as any,
      affiliationBilling as any,
      audit as any,
      outbox as any,
      assistantUserIds as any,
    );

    return {
      tx,
      webhookEvents,
      gateway,
      kashier,
      fawryGateway,
      findPayment,
      captureOnlinePayment,
      markFailed,
      handleLatePayment,
      processWalletTopUp,
      holds,
      slots,
      appointments,
      affiliationBilling,
      audit,
      outbox,
      assistantUserIds,
      useCase,
    };
  }

  it('rejects an unverified/invalid signature before touching webhook_events or the database', async () => {
    const { webhookEvents, gateway, useCase } = setup();
    gateway.verifyWebhookSignature.mockReturnValue(false);

    const result = await useCase.execute({ provider: 'paymob', rawBody, hmac: 'bad' });

    expect(result).toEqual({ handled: false });
    expect(webhookEvents.tryRecordFirstDelivery).not.toHaveBeenCalled();
  });

  describe('Kashier (File 12 Part 58)', () => {
    it("verifies with Kashier's adapter and records the delivery under its name", async () => {
      const { tx, webhookEvents, gateway, kashier, findPayment, processWalletTopUp, useCase } = setup();
      findPayment.execute.mockResolvedValue(walletTopUpPayment);

      const result = await useCase.execute({ provider: 'kashier', rawBody, hmac: 'k-sig' });

      expect(result).toEqual({ handled: true });
      expect(kashier.verifyWebhookSignature).toHaveBeenCalledWith(rawBody, 'k-sig');
      expect(gateway.verifyWebhookSignature).not.toHaveBeenCalled();
      expect(webhookEvents.tryRecordFirstDelivery).toHaveBeenCalledWith(tx, expect.objectContaining({ provider: 'kashier', idempotencyKey: 'kashier:TX-1:SUCCESS' }));
      expect(findPayment.execute).toHaveBeenCalledWith(tx, 'attempt-1', 'kashier');
      expect(processWalletTopUp.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1' });
    });

    it('rejects a bad signature before touching the database', async () => {
      const { webhookEvents, kashier, useCase } = setup();
      kashier.verifyWebhookSignature.mockReturnValue(false);
      await expect(useCase.execute({ provider: 'kashier', rawBody, hmac: undefined })).resolves.toEqual({ handled: false });
      expect(webhookEvents.tryRecordFirstDelivery).not.toHaveBeenCalled();
    });

    it('acknowledges a refund or pending delivery without recording it or failing the attempt', async () => {
      const { webhookEvents, kashier, markFailed, processWalletTopUp, useCase } = setup();
      kashier.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: 'TX-1', success: false, ignored: true });
      await expect(useCase.execute({ provider: 'kashier', rawBody, hmac })).resolves.toEqual({ handled: true });
      expect(webhookEvents.tryRecordFirstDelivery).not.toHaveBeenCalled();
      expect(markFailed.execute).not.toHaveBeenCalled();
      expect(processWalletTopUp.execute).not.toHaveBeenCalled();
    });

    it('never credits a success whose amount differs from the intent', async () => {
      const { kashier, findPayment, processWalletTopUp, useCase } = setup();
      jest.spyOn((useCase as any).logger, 'error').mockImplementation();
      findPayment.execute.mockResolvedValue(walletTopUpPayment);
      kashier.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: 'k', success: true, amountCents: 200, currency: 'EGP' });
      await expect(useCase.execute({ provider: 'kashier', rawBody, hmac })).resolves.toEqual({ handled: false });
      expect(processWalletTopUp.execute).not.toHaveBeenCalled();
    });
  });

  it('is a safe no-op for a duplicate delivery of an already-recorded webhook event', async () => {
    const { webhookEvents, findPayment, useCase } = setup();
    webhookEvents.tryRecordFirstDelivery.mockResolvedValue(false);

    const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

    expect(result).toEqual({ handled: true });
    expect(findPayment.execute).not.toHaveBeenCalled();
  });

  it('reports unhandled for a gateway reference matching no known attempt', async () => {
    const { findPayment, useCase } = setup();
    findPayment.execute.mockResolvedValue(null);

    const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

    expect(result).toEqual({ handled: false });
  });

  it('reports unhandled for an unknown provider, before touching webhook_events', async () => {
    const { webhookEvents, useCase } = setup();

    const result = await useCase.execute({ provider: 'stripe', rawBody, hmac });

    expect(result).toEqual({ handled: false });
    expect(webhookEvents.tryRecordFirstDelivery).not.toHaveBeenCalled();
  });

  it('treats provider=fawry as unknown (Fawry is disabled): unhandled, never verified or recorded', async () => {
    const { gateway, fawryGateway, webhookEvents, useCase } = setup();

    const result = await useCase.execute({ provider: 'fawry', rawBody, hmac: undefined });

    expect(result).toEqual({ handled: false });
    expect(fawryGateway.verifyWebhookSignature).not.toHaveBeenCalled();
    expect(gateway.verifyWebhookSignature).not.toHaveBeenCalled();
    expect(webhookEvents.tryRecordFirstDelivery).not.toHaveBeenCalled();
  });

  describe('amount / currency verification (success events only)', () => {
    function arrangeSuccess(payment: any) {
      const s = setup();
      s.findPayment.execute.mockResolvedValue(payment);
      s.holds.findByPaymentIntentId.mockResolvedValue(activeHold);
      s.holds.markConverted.mockResolvedValue(undefined);
      s.slots.findById.mockResolvedValue(slot);
      s.slots.markBooked.mockResolvedValue(true);
      s.affiliationBilling.execute.mockResolvedValue(billing);
      s.appointments.create.mockResolvedValue({ id: 'appointment-1' });
      return s;
    }

    it.each([
      ['amount differs', { amountCents: 100, currency: 'EGP' }],
      ['currency differs', { amountCents: 20000, currency: 'USD' }],
      ['amount missing', { amountCents: undefined, currency: 'EGP' }],
      ['currency missing', { amountCents: 20000, currency: undefined }],
    ])('does not credit/confirm anything when the %s', async (_label, collected) => {
      const { gateway, processWalletTopUp, captureOnlinePayment, appointments, handleLatePayment, findPayment, useCase } = setup();
      gateway.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: true, ...collected });
      findPayment.execute.mockResolvedValue(walletTopUpPayment);

      await expect(useCase.execute({ provider: 'paymob', rawBody, hmac })).resolves.toEqual({ handled: false });

      expect(processWalletTopUp.execute).not.toHaveBeenCalled();
      expect(captureOnlinePayment.execute).not.toHaveBeenCalled();
      expect(handleLatePayment.execute).not.toHaveBeenCalled();
      expect(appointments.create).not.toHaveBeenCalled();
    });

    it('compares in minor units, so a 12.00 intent matches amount_cents 1200 (case-insensitive currency)', async () => {
      const { gateway, appointments, useCase } = arrangeSuccess({ ...appointmentPayment, amount: '12.00' });
      gateway.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: true, amountCents: 1200, currency: 'egp' });

      await expect(useCase.execute({ provider: 'paymob', rawBody, hmac })).resolves.toEqual({ handled: true });
      expect(appointments.create).toHaveBeenCalled();
    });

    it('does not require amount/currency on a FAILURE event', async () => {
      const { gateway, markFailed, findPayment, useCase } = setup();
      gateway.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: false, failureCode: 'DO_NOT_HONOR' });
      findPayment.execute.mockResolvedValue(appointmentPayment);

      await expect(useCase.execute({ provider: 'paymob', rawBody, hmac })).resolves.toEqual({ handled: true });
      expect(markFailed.execute).toHaveBeenCalled();
    });
  });

  describe('WALLET_TOPUP payable', () => {
    it('credits the wallet on a successful webhook (scenario: wallet top-up success)', async () => {
      const { tx, findPayment, processWalletTopUp, useCase } = setup();
      findPayment.execute.mockResolvedValue(walletTopUpPayment);

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(processWalletTopUp.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1' });
      expect(result).toEqual({ handled: true });
    });

    it('marks the attempt failed on a failure webhook (scenario: wallet top-up failure)', async () => {
      const { tx, findPayment, gateway, markFailed, processWalletTopUp, useCase } = setup();
      findPayment.execute.mockResolvedValue(walletTopUpPayment);
      gateway.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: false, failureCode: 'INSUFFICIENT_FUNDS' });

      await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(markFailed.execute).toHaveBeenCalledWith(tx, { paymentAttemptId: 'attempt-1', paymentIntentId: 'intent-1', failureCode: 'INSUFFICIENT_FUNDS' });
      expect(processWalletTopUp.execute).not.toHaveBeenCalled();
    });
  });

  describe('APPOINTMENT payable', () => {
    it('marks the attempt failed on a failure webhook (scenario: failed card payment)', async () => {
      const { tx, findPayment, gateway, markFailed, useCase } = setup();
      findPayment.execute.mockResolvedValue(appointmentPayment);
      gateway.parseWebhookEvent.mockReturnValue({ gatewayReference: 'attempt-1', gatewayTransactionId: '999', success: false, failureCode: 'DO_NOT_HONOR' });

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(markFailed.execute).toHaveBeenCalledWith(tx, { paymentAttemptId: 'attempt-1', paymentIntentId: 'intent-1', failureCode: 'DO_NOT_HONOR' });
      expect(result).toEqual({ handled: true });
    });

    it('is a no-op when the intent was already resolved by an earlier delivery (scenario: duplicate Fawry/wallet webhook)', async () => {
      const { holds, findPayment, useCase } = setup();
      findPayment.execute.mockResolvedValue({ ...appointmentPayment, intentStatus: 'CAPTURED', attemptStatus: 'SUCCEEDED' });

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(result).toEqual({ handled: true });
      expect(holds.findByPaymentIntentId).not.toHaveBeenCalled();
    });

    it('converts the hold, books the slot, captures the payment, and creates the CONFIRMED appointment (scenario: successful card webhook)', async () => {
      const { tx, findPayment, holds, slots, appointments, affiliationBilling, captureOnlinePayment, audit, outbox, useCase } = setup();
      findPayment.execute.mockResolvedValue(appointmentPayment);
      holds.findByPaymentIntentId.mockResolvedValue(activeHold);
      holds.markConverted.mockResolvedValue(undefined);
      slots.findById.mockResolvedValue(slot);
      slots.markBooked.mockResolvedValue(true);
      affiliationBilling.execute.mockResolvedValue(billing);
      appointments.create.mockResolvedValue({ id: 'appointment-1' });

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(holds.markConverted).toHaveBeenCalledWith(tx, 'hold-1', 1, expect.any(Date));
      expect(slots.markBooked).toHaveBeenCalledWith(tx, 'slot-1');
      expect(captureOnlinePayment.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', paidAttempt });
      expect(appointments.create).toHaveBeenCalledWith(tx, expect.objectContaining({ id: 'appointment-1', slotId: 'slot-1', patientId: 'patient-1' }));
      expect(audit.record).toHaveBeenCalled();
      expect(outbox.emit).toHaveBeenCalledWith(tx, 'AppointmentConfirmed', expect.objectContaining({ appointmentId: 'appointment-1' }));
      expect(result).toEqual({ handled: true });
    });

    it('carries the person the hold was made for onto the appointment', async () => {
      const { findPayment, holds, slots, appointments, affiliationBilling, useCase } = setup();
      const bookedFor = { booked_for_name: 'فاطمة أحمد', booked_for_phone: '+201001234567', booked_for_governorate: 'DAK', booked_for_city: 'ميت غمر', booked_for_area: null };
      findPayment.execute.mockResolvedValue(appointmentPayment);
      holds.findByPaymentIntentId.mockResolvedValue({ ...activeHold, ...bookedFor });
      slots.findById.mockResolvedValue(slot);
      slots.markBooked.mockResolvedValue(true);
      affiliationBilling.execute.mockResolvedValue(billing);
      appointments.create.mockResolvedValue({ id: 'appointment-1' });

      await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(appointments.create.mock.calls[0][1]).toMatchObject({ patientId: 'patient-1', bookedFor });
    });

    describe('telling the clinic about a paid booking (File 12 Part 60)', () => {
      function arrange(hold: any = activeHold) {
        const s = setup();
        s.findPayment.execute.mockResolvedValue(appointmentPayment);
        s.holds.findByPaymentIntentId.mockResolvedValue(hold);
        s.slots.findById.mockResolvedValue(slot);
        s.slots.markBooked.mockResolvedValue(true);
        s.affiliationBilling.execute.mockResolvedValue(billing);
        s.appointments.create.mockResolvedValue({ id: 'appointment-1' });
        const events = () => s.outbox.emit.mock.calls.map((call: unknown[]) => [call[1], call[2]]);
        return { ...s, events };
      }

      it('tells the doctor and every assistant of that branch, once each', async () => {
        const { tx, assistantUserIds, events, useCase } = arrange();

        await useCase.execute({ provider: 'kashier', rawBody, hmac });

        expect(assistantUserIds.execute).toHaveBeenCalledWith(tx, 'branch-1');
        expect(events()).toEqual([
          ['AppointmentConfirmed', { appointmentId: 'appointment-1', slotId: 'slot-1', patientId: 'patient-1', visitNumber: 7 }],
          ['NewAppointmentBookedForDoctor', { appointmentId: 'appointment-1', doctorUserId: 'doctor-user-1' }],
          ['NewAppointmentBookedForAssistant', { appointmentId: 'appointment-1', assistantUserId: 'assistant-1' }],
          ['NewAppointmentBookedForAssistant', { appointmentId: 'appointment-1', assistantUserId: 'assistant-2' }],
        ]);
      });

      it('uses the reschedule wording when the hold replaces an earlier appointment', async () => {
        const { events, useCase } = arrange({ ...activeHold, rescheduled_from_appointment_id: 'appointment-0' });

        await useCase.execute({ provider: 'kashier', rawBody, hmac });

        expect(events().map(([name]: any) => name)).toEqual([
          'AppointmentConfirmed', 'AppointmentRescheduledForDoctor', 'AppointmentRescheduledForAssistant', 'AppointmentRescheduledForAssistant',
        ]);
      });

      it('tells nobody for a replayed delivery, or a payment that came too late', async () => {
        const replay = arrange();
        replay.webhookEvents.tryRecordFirstDelivery.mockResolvedValue(false);
        await replay.useCase.execute({ provider: 'kashier', rawBody, hmac });
        expect(replay.events()).toEqual([]);

        const late = arrange({ ...activeHold, status: 'EXPIRED' });
        await late.useCase.execute({ provider: 'kashier', rawBody, hmac });
        expect(late.events()).toEqual([]);
      });
    });

    it('records a second paid attempt on a settled intent for a manual refund, and changes nothing else', async () => {
      const { tx, findPayment, audit, captureOnlinePayment, handleLatePayment, appointments, useCase } = setup();
      const error = jest.spyOn((useCase as any).logger, 'error').mockImplementation();
      findPayment.execute.mockResolvedValue({ ...appointmentPayment, paymentAttemptId: 'attempt-2', intentStatus: 'CAPTURED', attemptStatus: 'INITIATED' });

      await expect(useCase.execute({ provider: 'kashier', rawBody, hmac })).resolves.toEqual({ handled: true });

      expect(error).toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'payments.payment_attempt.duplicate_payment_detected', resourceId: 'attempt-2' }));
      expect(captureOnlinePayment.execute).not.toHaveBeenCalled();
      expect(handleLatePayment.execute).not.toHaveBeenCalled();
      expect(appointments.create).not.toHaveBeenCalled();
    });

    it('a retried success webhook creates no second appointment (intent already CAPTURED)', async () => {
      const { findPayment, holds, appointments, useCase } = setup();
      findPayment.execute.mockResolvedValue({ ...appointmentPayment, intentStatus: 'CAPTURED', attemptStatus: 'SUCCEEDED' });
      holds.findByPaymentIntentId.mockResolvedValue(activeHold);

      await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(appointments.create).not.toHaveBeenCalled();
    });

    it('does NOT confirm and instead auto-refunds when the hold already expired before the webhook arrived (scenario: webhook after expiration)', async () => {
      const { tx, findPayment, holds, handleLatePayment, appointments, useCase } = setup();
      findPayment.execute.mockResolvedValue(appointmentPayment);
      holds.findByPaymentIntentId.mockResolvedValue({ ...activeHold, status: 'EXPIRED' });

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(handleLatePayment.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', paidAttempt });
      expect(appointments.create).not.toHaveBeenCalled();
      expect(result).toEqual({ handled: true });
    });


    it('gives the money back when the expiry sweep already cancelled the intent, and never confirms', async () => {
      const { tx, findPayment, holds, handleLatePayment, appointments, useCase } = setup();
      findPayment.execute.mockResolvedValue({ ...appointmentPayment, intentStatus: 'CANCELLED' });

      await expect(useCase.execute({ provider: 'paymob', rawBody, hmac })).resolves.toEqual({ handled: true });

      expect(handleLatePayment.execute).toHaveBeenCalledWith(tx, { paymentIntentId: 'intent-1', paidAttempt });
      expect(holds.findByPaymentIntentId).not.toHaveBeenCalled();
      expect(appointments.create).not.toHaveBeenCalled();
    });

    it('does NOT confirm and instead auto-refunds when the hold is found but its expires_at already passed', async () => {
      const { findPayment, holds, handleLatePayment, useCase } = setup();
      findPayment.execute.mockResolvedValue(appointmentPayment);
      holds.findByPaymentIntentId.mockResolvedValue({ ...activeHold, expires_at: new Date(Date.now() - 1000) });

      await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(handleLatePayment.execute).toHaveBeenCalled();
    });

    it('falls back to the late-payment path when markConverted loses the race to a concurrent expiry sweep (scenario: payment success racing with expiration)', async () => {
      const { findPayment, holds, handleLatePayment, appointments, useCase } = setup();
      findPayment.execute.mockResolvedValue(appointmentPayment);
      holds.findByPaymentIntentId.mockResolvedValue(activeHold);
      holds.markConverted.mockRejectedValue(new OptimisticLockError('hold-1', 1));

      const result = await useCase.execute({ provider: 'paymob', rawBody, hmac });

      expect(handleLatePayment.execute).toHaveBeenCalled();
      expect(appointments.create).not.toHaveBeenCalled();
      expect(result).toEqual({ handled: true });
    });
  });
});
