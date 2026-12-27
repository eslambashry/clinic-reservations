import { copyBookedForColumns, toBookedFor, toBookedForColumns } from './booked-for';

const columns = {
  booked_for_name: 'فاطمة أحمد',
  booked_for_phone: '+201001234567',
  booked_for_governorate: 'DAK',
  booked_for_city: 'ميت غمر',
  booked_for_area: null,
};

describe('booked-for columns', () => {
  it('writes the entered details and reads them back unchanged, with a blank area as none', () => {
    const written = toBookedForColumns({ fullName: 'فاطمة أحمد', phone: '+201001234567', residence: { governorate: 'DAK', city: 'ميت غمر', area: '' } });
    expect(written).toEqual(columns);
    expect(toBookedFor(written)).toEqual({ fullName: 'فاطمة أحمد', phone: '+201001234567', residence: { governorate: 'DAK', city: 'ميت غمر', area: null } });
  });

  it('copies only its own columns to the next row, and nothing for an own visit', () => {
    expect(copyBookedForColumns({ ...columns, id: 'row' } as any)).toEqual(columns);
    expect(copyBookedForColumns({ ...columns, booked_for_name: null })).toBeUndefined();
  });
});
