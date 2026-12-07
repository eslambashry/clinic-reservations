-- Keep history and the existing slot FK while permitting a released slot to
-- acquire another appointment. Create the replacement before removing the
-- old uniqueness guarantee; both changes commit atomically.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX "appointments_slot_id_idx" ON "appointments"("slot_id");
CREATE UNIQUE INDEX "appointments_occupying_slot_id_key" ON "appointments"("slot_id")
WHERE "status" NOT IN ('CANCELLED', 'RESCHEDULED');
DROP INDEX "appointments_slot_id_key";

COMMIT;
