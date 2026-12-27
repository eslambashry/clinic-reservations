import { Prisma } from '@prisma/client';
import { AccessTokenPayload } from './jwt-payload.interface';
import { BusinessRuleError, NotFoundError } from '../errors/domain-errors';

/** A rollout capability, never an authentication claim. Missing/unknown is incompatible. */
export function legacyGuestClinician(actor: AccessTokenPayload): boolean {
  return (actor.contextType === 'DOCTOR' || actor.contextType === 'CLINIC_STAFF')
    && actor.guestVisitProtocol !== 1;
}

export function guestBookingsEnabled(): boolean {
  return process.env.GUEST_BOOKINGS_ENABLED === 'true';
}

export function requireGuestBookingEnabled(): void {
  if (!guestBookingsEnabled()) {
    throw new BusinessRuleError('GUEST_BOOKINGS_DISABLED', 'Booking for others is not available yet.');
  }
}

/** Called only after existing ownership/role checks. Unknown lineage fails closed by existing scope. */
export async function assertGuestVisitCompatible(
  db: Prisma.TransactionClient,
  actor: AccessTokenPayload,
  appointmentIds: Array<string | null | undefined>,
  resource: string,
  resourceId: string,
): Promise<void> {
  const ids = appointmentIds.filter((id): id is string => Boolean(id));
  if (!legacyGuestClinician(actor) || !ids.length) return;
  const guest = await db.appointment.findFirst({
    where: { id: { in: ids }, booked_for_name: { not: null } },
    select: { id: true },
  });
  if (guest) throw new NotFoundError(resource, resourceId);
}
