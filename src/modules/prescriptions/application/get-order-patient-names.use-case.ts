import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GetBookedForNamesUseCase } from '../../scheduling-appointments/application/get-booked-for-names.use-case';
import { PrescriptionRepository } from '../infrastructure/prescription.repository';

export interface OrderPatientRef {
  id: string;
  appointment_id: string | null;
  prescription_id: string | null;
}

/**
 * File 12 Part 61: order id -> the examined person's name, for pharmacy and lab
 * orders that came out of a visit booked for someone else. The prescription says
 * who was examined, so its visit wins over the one the order names (a clinic
 * handover may be collected at another visit). Orders for the account holder are
 * absent.
 */
@Injectable()
export class GetOrderPatientNamesUseCase {
  constructor(
    @Inject(PrescriptionRepository) private readonly prescriptions: PrescriptionRepository,
    @Inject(GetBookedForNamesUseCase) private readonly bookedForNames: GetBookedForNamesUseCase,
  ) {}

  async execute(db: Prisma.TransactionClient, orders: OrderPatientRef[]): Promise<Map<string, string>> {
    const viaPrescription = orders.flatMap((order) => (order.prescription_id ? [order.prescription_id] : []));
    const appointmentByPrescription = await this.prescriptions.findAppointmentIds(db, viaPrescription);
    const appointmentByOrder = new Map<string, string>();
    for (const order of orders) {
      const appointmentId = (order.prescription_id ? appointmentByPrescription.get(order.prescription_id) : undefined) ?? order.appointment_id;
      if (appointmentId) appointmentByOrder.set(order.id, appointmentId);
    }

    const names = await this.bookedForNames.execute(db, [...appointmentByOrder.values()]);
    const result = new Map<string, string>();
    for (const [orderId, appointmentId] of appointmentByOrder) {
      const name = names.get(appointmentId);
      if (name) result.set(orderId, name);
    }
    return result;
  }
}
