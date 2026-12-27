import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppointmentRepository } from '../infrastructure/appointment.repository';

/**
 * File 12 Part 61: appointment id -> the person it was booked for. Prescriptions,
 * pharmacy and lab orders belong to the account holder, but must carry the name
 * of the person who was examined. Ids of the account holder's own visits are
 * absent from the map. No authorization here: callers pass ids off rows they
 * already authorized.
 */
@Injectable()
export class GetBookedForNamesUseCase {
  constructor(@Inject(AppointmentRepository) private readonly appointments: AppointmentRepository) {}

  execute(db: Prisma.TransactionClient, appointmentIds: string[]): Promise<Map<string, string>> {
    return this.appointments.findBookedForNames(db, [...new Set(appointmentIds)]);
  }
}
