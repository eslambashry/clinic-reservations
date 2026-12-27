import { GetPharmacyOrderUseCase } from './get-pharmacy-order.use-case';

function setup() {
  const prisma = {} as any;
  const pharmacyOrders = { findSingleRoutedNamesByOrderIds: jest.fn().mockResolvedValue(new Map()), findBrandNamesByBranchIds: jest.fn().mockResolvedValue(new Map([['branch-1', 'Synthetic Pharmacy']])),  findById: jest.fn(), findUnassignedTerminalForBranch: jest.fn().mockResolvedValue(null) };
  const getActiveRoleMembership = { execute: jest.fn(), executeByRoleMembershipId: jest.fn() };
  const getUserSummary = { execute: jest.fn() };
  const getPrescriptionSummary = { execute: jest.fn() };
  const resolveDoctorScope = { execute: jest.fn().mockResolvedValue({ doctorUserId: 'doctor-user-1' }) };
  const orderPatientNames = { execute: jest.fn().mockResolvedValue(new Map()) };
  const useCase = new GetPharmacyOrderUseCase(prisma, pharmacyOrders as any, getActiveRoleMembership as any, getUserSummary as any, getPrescriptionSummary as any, resolveDoctorScope as any, orderPatientNames as any);
  return { orderPatientNames, pharmacyOrders, getActiveRoleMembership, getUserSummary, getPrescriptionSummary, resolveDoctorScope, useCase };
}

describe('GetPharmacyOrderUseCase', () => {
  const patientActor = { sub: 'patient-1', roleMembershipId: 'm-1', roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] } as any;
  const staffActor = { sub: 'staff-1', roleMembershipId: 'm-2', roleCode: 'PHARMACY_STAFF', contextType: 'PHARMACY_STAFF', permissions: [] } as any;

  const order = {
    id: 'order-1',
    status: 'ACCEPTED',
    fulfillment_type: 'PICKUP',
    patient_id: 'patient-1',
    prescription_id: 'presc-1',
    pharmacy_branch_id: 'branch-1',
    created_at: new Date('2026-08-29T10:00:00Z'),
    updated_at: new Date('2026-08-29T10:05:00Z'),
    // Real Prisma.Decimal implements both — `.toString()` strips trailing
    // zeros (decimal.js), `.toFixed(n)` doesn't. A mock with only
    // `toString` let a real `.toFixed(2)` vs `.toString()` bug through
    // unnoticed (2026-08-29 production-readiness pass) — kept both here so
    // it can't happen again.
    total_price: { toString: () => '225', toFixed: (n: number) => (225).toFixed(n) },
    currency: 'EGP',
    estimated_ready_minutes: 45,
    staff_note: 'all available',
    quoted_at: new Date('2026-08-29T10:05:00Z'),
    rejection_reason: null,
    rejection_note: null,
    rejected_at: null,
  };
  const patient = { id: 'patient-1', firstName: 'Sara', lastName: 'Ali', phoneMasked: '***1234' };
  const prescription = { id: 'presc-1', source: 'PATIENT_UPLOADED', status: 'ACCEPTED', expiresAt: null, doctorId: null, notes: 'Take with food', images: [] };
  const doctorActor = { sub: 'doctor-user-1', roleMembershipId: 'm-3', roleCode: 'DOCTOR', contextType: 'DOCTOR', permissions: [] } as any;
  const assistantActor = { sub: 'assistant-user-1', roleMembershipId: 'm-4', roleCode: 'CLINIC_STAFF', contextType: 'CLINIC_STAFF', permissions: [] } as any;

  it('returns the order for the owning patient, with a quote block', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue(order);
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);

    const result = await useCase.execute('order-1', patientActor);

    expect(result.patient).toEqual(patient);
    expect(result.pharmacyName).toBe('Synthetic Pharmacy');
    expect(result.routedPharmacyName).toBeNull();
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).not.toHaveBeenCalled();
    expect(pharmacyOrders.findBrandNamesByBranchIds).toHaveBeenCalledWith(expect.anything(), ['branch-1']);
    expect(result.quote).toEqual({ totalPrice: '225.00', currency: 'EGP', estimatedReadyMinutes: 45, note: 'all available', quotedAt: '2026-08-29T10:05:00.000Z' });
    expect(result.rejection).toBeNull();
    expect(result.patientNote).toBe('Take with food');
  });

  it('returns the order for the assigned pharmacy branch staff', async () => {
    const { pharmacyOrders, getActiveRoleMembership, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue(order);
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ roleMembershipId: 'm-2', contextId: 'branch-1' });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);

    const result = await useCase.execute('order-1', staffActor);

    expect(result.id).toBe('order-1');
  });

  it('404s for pharmacy staff from a different branch', async () => {
    const { pharmacyOrders, getActiveRoleMembership, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue(order);
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ roleMembershipId: 'm-2', contextId: 'other-branch' });

    await expect(useCase.execute('order-1', staffActor)).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('returns local decline history only for the branch that received it', async () => {
    const { pharmacyOrders, getActiveRoleMembership, getUserSummary, getPrescriptionSummary, useCase } = setup();
    const unassigned = { ...order, pharmacy_branch_id: null, status: 'RECEIVED', total_price: null, staff_note: null };
    pharmacyOrders.findById.mockResolvedValue(unassigned);
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ contextId: 'branch-1' });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);
    await expect(useCase.execute('order-1', staffActor)).rejects.toMatchObject({ httpStatus: 404 });
    pharmacyOrders.findUnassignedTerminalForBranch.mockResolvedValue(unassigned);
    await expect(useCase.execute('order-1', staffActor)).resolves.toMatchObject({ status: 'REJECTED', quote: null, patientNote: null, prescription: { images: [] } });
    expect(pharmacyOrders.findUnassignedTerminalForBranch).toHaveBeenCalledWith(expect.anything(), 'order-1', 'branch-1');
    await expect(useCase.execute('order-1', patientActor)).resolves.toMatchObject({ status: 'RECEIVED' });
  });

  it('404s for a patient who does not own the order', async () => {
    const { pharmacyOrders, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, patient_id: 'someone-else' });

    await expect(useCase.execute('order-1', patientActor)).rejects.toMatchObject({ httpStatus: 404 });
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).not.toHaveBeenCalled();
  });

  it('gives the prescribing doctor and submitting assistant the sole routed destination before assignment', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, created_by_user_id: 'assistant-user-1', pharmacy_branch_id: null });
    pharmacyOrders.findSingleRoutedNamesByOrderIds.mockResolvedValue(new Map([['order-1', 'Synthetic Destination']]));
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue({ ...prescription, source: 'DOCTOR_ISSUED', doctorId: 'doctor-user-1' });

    const expected = { id: 'order-1', pharmacyName: null, routedPharmacyName: 'Synthetic Destination' };
    await expect(useCase.execute('order-1', doctorActor)).resolves.toMatchObject(expected);
    await expect(useCase.execute('order-1', assistantActor)).resolves.toMatchObject(expected);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenCalledTimes(2);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenCalledWith(expect.anything(), ['order-1']);
  });

  it('404s for a different assistant in the same provider domain', async () => {
    const { pharmacyOrders, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, created_by_user_id: 'another-assistant' });
    getPrescriptionSummary.execute.mockResolvedValue({ ...prescription, source: 'DOCTOR_ISSUED', doctorId: 'doctor-user-1' });

    await expect(useCase.execute('order-1', assistantActor)).rejects.toMatchObject({ httpStatus: 404 });
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).not.toHaveBeenCalled();
  });

  it('never looks up routing for a doctor who did not prescribe the order', async () => {
    const { pharmacyOrders, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, pharmacy_branch_id: null });
    getPrescriptionSummary.execute.mockResolvedValue({ ...prescription, doctorId: 'unrelated-doctor' });

    await expect(useCase.execute('order-1', doctorActor)).rejects.toMatchObject({ httpStatus: 404 });
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).not.toHaveBeenCalled();
  });

  it('returns the sole recorded routing destination separately from the unclaimed assignment', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, pharmacy_branch_id: null, status: 'RECEIVED' });
    pharmacyOrders.findSingleRoutedNamesByOrderIds.mockResolvedValue(new Map([['order-1', 'Synthetic Destination']]));
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);

    await expect(useCase.execute('order-1', patientActor)).resolves.toMatchObject({
      pharmacyName: null,
      routedPharmacyName: 'Synthetic Destination',
    });
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenCalledWith(expect.anything(), ['order-1']);
  });

  it('does not expose an invented assignment or an ambiguous destination', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, pharmacy_branch_id: null });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);
    await expect(useCase.execute('order-1', patientActor)).resolves.toMatchObject({ pharmacyName: null, routedPharmacyName: null });
  });

  it('does not expose candidate names on an unassigned order', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, pharmacy_branch_id: null });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);
    await expect(useCase.execute('order-1', patientActor)).resolves.toMatchObject({ pharmacyName: null });
  });

  it('returns a null quote before one has been submitted', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue({ ...order, total_price: null, currency: null, quoted_at: null, staff_note: null });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);

    const result = await useCase.execute('order-1', patientActor);

    expect(result.quote).toBeNull();
  });

  it('resolves a DOCTOR_ISSUED prescription\'s doctorName via a second lookup', async () => {
    const { pharmacyOrders, getUserSummary, getPrescriptionSummary, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue(order);
    getUserSummary.execute.mockImplementation(async (_tx: unknown, id: string) =>
      id === 'patient-1' ? patient : { id: 'doctor-1', firstName: 'Omar', lastName: 'Hassan', phoneMasked: '***9999' },
    );
    getPrescriptionSummary.execute.mockResolvedValue({ ...prescription, source: 'DOCTOR_ISSUED', doctorId: 'doctor-1' });

    const result = await useCase.execute('order-1', patientActor);

    expect(result.prescription.doctorName).toBe('Omar Hassan');
  });

  it('names the person the visit was booked for, keeping the account holder id and masked phone', async () => {
    const { pharmacyOrders, getActiveRoleMembership, getUserSummary, getPrescriptionSummary, orderPatientNames, useCase } = setup();
    pharmacyOrders.findById.mockResolvedValue(order);
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ contextId: 'branch-1' });
    getUserSummary.execute.mockResolvedValue(patient);
    getPrescriptionSummary.execute.mockResolvedValue(prescription);
    orderPatientNames.execute.mockResolvedValue(new Map([['order-1', 'فاطمة أحمد']]));

    const result = await useCase.execute('order-1', staffActor);

    expect(result.bookedForName).toBe('فاطمة أحمد');
    expect(result.patient).toEqual({ id: 'patient-1', firstName: 'فاطمة أحمد', lastName: null, phoneMasked: '***1234' });
  });
});
