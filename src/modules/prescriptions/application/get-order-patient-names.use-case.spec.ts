import { GetOrderPatientNamesUseCase } from './get-order-patient-names.use-case';

describe('GetOrderPatientNamesUseCase', () => {
  function setup() {
    const prescriptions = { findAppointmentIds: jest.fn().mockResolvedValue(new Map([['rx-2', 'appt-2'], ['rx-3', 'appt-own']])) };
    const bookedForNames = { execute: jest.fn().mockResolvedValue(new Map([['appt-1', 'فاطمة'], ['appt-2', 'كريم']])) };
    return { prescriptions, bookedForNames, useCase: new GetOrderPatientNamesUseCase(prescriptions as any, bookedForNames as any) };
  }

  it("takes the visit from the prescription, then from the order, and skips the account holder's own", async () => {
    const { prescriptions, useCase } = setup();
    const names = await useCase.execute({} as any, [
      { id: 'o-1', appointment_id: 'appt-1', prescription_id: 'rx-1' },
      { id: 'o-2', appointment_id: null, prescription_id: 'rx-2' },
      { id: 'o-3', appointment_id: null, prescription_id: 'rx-3' },
      // Prescribed at the account holder's own visit, handed over at the other person's.
      { id: 'o-4', appointment_id: 'appt-1', prescription_id: 'rx-3' },
      { id: 'o-5', appointment_id: null, prescription_id: null },
    ]);

    expect(prescriptions.findAppointmentIds).toHaveBeenCalledWith(expect.anything(), ['rx-1', 'rx-2', 'rx-3', 'rx-3']);
    expect([...names]).toEqual([['o-1', 'فاطمة'], ['o-2', 'كريم']]);
  });
});
