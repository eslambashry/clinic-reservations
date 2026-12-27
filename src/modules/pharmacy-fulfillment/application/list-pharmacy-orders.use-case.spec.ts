import { ListPharmacyOrdersUseCase } from './list-pharmacy-orders.use-case';

const patient = { id: 'patient-1', firstName: 'Sara', lastName: 'Ali', phoneMasked: '***1234' };
const prescription = { id: 'presc-1', source: 'PATIENT_UPLOADED', status: 'ACCEPTED', expiresAt: null, doctorId: null, images: [] };

function setup() {
  const prisma = {} as any;
  const pharmacyOrders = { findSingleRoutedNamesByOrderIds: jest.fn().mockResolvedValue(new Map()), findBrandNamesByBranchIds: jest.fn().mockResolvedValue(new Map([['branch-1', 'Synthetic Pharmacy']])),  findForPatient: jest.fn(), findForBranch: jest.fn(), findForDoctor: jest.fn() };
  const getActiveRoleMembership = { executeByRoleMembershipId: jest.fn() };
  const getUserSummary = { execute: jest.fn().mockResolvedValue(patient) };
  const getPrescriptionSummary = { execute: jest.fn().mockResolvedValue(prescription) };
  const resolveDoctorScope = { execute: jest.fn().mockResolvedValue({ doctorUserId: 'doctor-user-1' }) };
  const orderPatientNames = { execute: jest.fn().mockResolvedValue(new Map()) };
  const useCase = new ListPharmacyOrdersUseCase(
    prisma,
    pharmacyOrders as any,
    getActiveRoleMembership as any,
    getUserSummary as any,
    getPrescriptionSummary as any,
    resolveDoctorScope as any,
    orderPatientNames as any,
  );
  return { orderPatientNames, prisma, pharmacyOrders, getActiveRoleMembership, getUserSummary, getPrescriptionSummary, resolveDoctorScope, useCase };
}

function row(id: string, createdAt: string) {
  return {
    id,
    status: 'RECEIVED',
    fulfillment_type: 'PICKUP',
    patient_id: 'patient-1',
    prescription_id: 'presc-1',
    created_at: new Date(createdAt),
    updated_at: new Date(createdAt),
    total_price: null,
    currency: null,
    estimated_ready_minutes: null,
    staff_note: null,
    quoted_at: null,
    rejection_reason: null,
    rejection_note: null,
    rejected_at: null,
  };
}

describe('ListPharmacyOrdersUseCase', () => {
  const patientActor = { sub: 'patient-1', roleMembershipId: 'm-1', roleCode: 'PATIENT', contextType: 'PATIENT', permissions: [] } as any;
  const staffActor = { sub: 'staff-1', roleMembershipId: 'm-2', roleCode: 'PHARMACY_STAFF', contextType: 'PHARMACY_STAFF', permissions: [] } as any;
  const doctorActor = { sub: 'doctor-user-1', roleMembershipId: 'm-3', roleCode: 'DOCTOR', contextType: 'DOCTOR', permissions: [] } as any;
  const assistantActor = { sub: 'assistant-user-1', roleMembershipId: 'm-4', roleCode: 'CLINIC_STAFF', contextType: 'CLINIC_STAFF', permissions: [] } as any;

  it("lists and enriches the caller's own orders for a PATIENT actor", async () => {
    const { pharmacyOrders, useCase } = setup();
    pharmacyOrders.findForPatient.mockResolvedValue([row('order-1', '2026-08-29T10:00:00Z')]);

    const result = await useCase.execute({}, patientActor);

    expect(pharmacyOrders.findForPatient).toHaveBeenCalledWith(
      expect.anything(),
      'patient-1',
      expect.objectContaining({ limit: 21, sortDirection: 'desc' }),
    );
    expect(result.orders).toEqual([expect.objectContaining({ id: 'order-1', patient })]);
  });

  it('returns assigned pharmacy brands in a single scoped page lookup', async () => {
    const { pharmacyOrders, prisma, useCase } = setup();
    pharmacyOrders.findForPatient.mockResolvedValue([
      { ...row('assigned', '2026-08-29T10:00:00Z'), pharmacy_branch_id: 'branch-1' },
      { ...row('unassigned', '2026-08-29T09:00:00Z'), pharmacy_branch_id: null },
      { ...row('next-page', '2026-08-29T08:00:00Z'), pharmacy_branch_id: 'branch-not-on-page' },
    ]);
    const result = await useCase.execute({ limit: 2 }, patientActor);
    expect(result.orders).toMatchObject([
      { id: 'assigned', pharmacyName: 'Synthetic Pharmacy' },
      { id: 'unassigned', pharmacyName: null },
    ]);
    expect(pharmacyOrders.findBrandNamesByBranchIds).toHaveBeenCalledTimes(1);
    expect(pharmacyOrders.findBrandNamesByBranchIds).toHaveBeenCalledWith(prisma, ['branch-1', null]);
  });

  it('returns an unassigned order single destination only from the authorized patient page', async () => {
    const { pharmacyOrders, prisma, useCase } = setup();
    pharmacyOrders.findForPatient.mockResolvedValue([
      { ...row('assigned', '2026-08-29T10:00:00Z'), pharmacy_branch_id: 'branch-1' },
      { ...row('single', '2026-08-29T09:00:00Z'), pharmacy_branch_id: null },
      { ...row('ambiguous', '2026-08-29T08:00:00Z'), pharmacy_branch_id: null },
      { ...row('next-page', '2026-08-29T07:00:00Z'), pharmacy_branch_id: null },
    ]);
    pharmacyOrders.findSingleRoutedNamesByOrderIds.mockResolvedValue(new Map([['single', 'Synthetic Destination']]));

    const result = await useCase.execute({ limit: 3 }, patientActor);

    expect(result.orders).toMatchObject([
      { id: 'assigned', pharmacyName: 'Synthetic Pharmacy', routedPharmacyName: null },
      { id: 'single', pharmacyName: null, routedPharmacyName: 'Synthetic Destination' },
      { id: 'ambiguous', pharmacyName: null, routedPharmacyName: null },
    ]);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenCalledTimes(1);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenCalledWith(prisma, ['single', 'ambiguous']);
  });

  it("lists the caller's branch queue for a PHARMACY_STAFF actor", async () => {
    const { pharmacyOrders, getActiveRoleMembership, useCase } = setup();
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ roleMembershipId: 'm-2', contextId: 'branch-1' });
    pharmacyOrders.findForBranch.mockResolvedValue([]);

    await useCase.execute({}, staffActor);

    expect(pharmacyOrders.findForBranch).toHaveBeenCalledWith(expect.anything(), 'branch-1', expect.objectContaining({ limit: 21 }));
  });

  it('does not expose or load routed names for the pharmacy branch incoming queue', async () => {
    const { pharmacyOrders, getActiveRoleMembership, useCase } = setup();
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue({ contextId: 'branch-1' });
    pharmacyOrders.findForBranch.mockResolvedValue([{ ...row('incoming', '2026-08-29T10:00:00Z'), pharmacy_branch_id: null }]);
    const result = await useCase.execute({}, staffActor);
    expect(result.orders).toMatchObject([{ id: 'incoming', routedPharmacyName: null }]);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).not.toHaveBeenCalled();
  });

  it('403s a PHARMACY_STAFF actor with no active branch assignment', async () => {
    const { getActiveRoleMembership, useCase } = setup();
    getActiveRoleMembership.executeByRoleMembershipId.mockResolvedValue(null);

    await expect(useCase.execute({}, staffActor)).rejects.toMatchObject({ httpStatus: 403 });
  });

  it('paginates: returns nextCursor only when more rows exist beyond the page, and enriches only the page (not the peek row)', async () => {
    const { pharmacyOrders, getUserSummary, useCase } = setup();
    const rows = [row('o-0', '2026-01-01T00:00:00Z'), row('o-1', '2026-01-02T00:00:00Z'), row('o-2', '2026-01-03T00:00:00Z')];
    pharmacyOrders.findForPatient.mockResolvedValue(rows);

    const result = await useCase.execute({ limit: 2 }, patientActor);

    expect(result.orders).toHaveLength(2);
    expect(result.nextCursor).not.toBeNull();
    expect(getUserSummary.execute).toHaveBeenCalledTimes(2);
  });

  it('returns a null nextCursor when the page is not full', async () => {
    const { pharmacyOrders, useCase } = setup();
    pharmacyOrders.findForPatient.mockResolvedValue([row('o-1', '2026-01-01T00:00:00Z')]);

    const result = await useCase.execute({ limit: 20 }, patientActor);

    expect(result.nextCursor).toBeNull();
  });

  it('returns the sole routed name only for pharmacy orders from the already-scoped doctor and assistant pages', async () => {
    const { prisma, pharmacyOrders, resolveDoctorScope, useCase } = setup();
    pharmacyOrders.findForDoctor
      .mockResolvedValueOnce([
        { ...row('doctor-visible-order', '2026-08-29T10:00:00Z'), pharmacy_branch_id: null },
        { ...row('peek-order', '2026-08-29T09:00:00Z'), pharmacy_branch_id: null },
      ])
      .mockResolvedValueOnce([
        { ...row('assistant-submitted-order', '2026-08-29T08:00:00Z'), pharmacy_branch_id: null },
      ]);
    pharmacyOrders.findSingleRoutedNamesByOrderIds
      .mockResolvedValueOnce(new Map([['doctor-visible-order', 'Doctor Destination']]))
      .mockResolvedValueOnce(new Map([['assistant-submitted-order', 'Assistant Destination']]));

    const doctorResult = await useCase.execute({ limit: 1 }, doctorActor);
    const assistantResult = await useCase.execute({}, assistantActor);

    expect(doctorResult.orders).toMatchObject([{ id: 'doctor-visible-order', pharmacyName: null, routedPharmacyName: 'Doctor Destination' }]);
    expect(assistantResult.orders).toMatchObject([{ id: 'assistant-submitted-order', pharmacyName: null, routedPharmacyName: 'Assistant Destination' }]);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenNthCalledWith(1, prisma, ['doctor-visible-order']);
    expect(pharmacyOrders.findSingleRoutedNamesByOrderIds).toHaveBeenNthCalledWith(2, prisma, ['assistant-submitted-order']);

    expect(resolveDoctorScope.execute).toHaveBeenCalledWith(doctorActor);
    expect(pharmacyOrders.findForDoctor).toHaveBeenNthCalledWith(1, expect.anything(), 'doctor-user-1', expect.objectContaining({ limit: 2 }), undefined);
    expect(pharmacyOrders.findForDoctor).toHaveBeenNthCalledWith(2, expect.anything(), 'doctor-user-1', expect.objectContaining({ limit: 21 }), 'assistant-user-1');
  });
});
