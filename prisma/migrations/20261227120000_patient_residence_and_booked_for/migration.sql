-- Patient residence and booking for someone else (File 12 Part 61). Additive only.
SET lock_timeout = '5s';

-- Where the account holder lives, exactly as they typed it (governorate is a picker code).
ALTER TABLE "users" ADD COLUMN "residence_governorate" TEXT;
ALTER TABLE "users" ADD COLUMN "residence_city" TEXT;
ALTER TABLE "users" ADD COLUMN "residence_area" TEXT;

-- The person a booking is for when it is not the account holder. NULL name = the account holder themself.
ALTER TABLE "appointment_holds" ADD COLUMN "booked_for_name" TEXT;
ALTER TABLE "appointment_holds" ADD COLUMN "booked_for_phone" TEXT;
ALTER TABLE "appointment_holds" ADD COLUMN "booked_for_governorate" TEXT;
ALTER TABLE "appointment_holds" ADD COLUMN "booked_for_city" TEXT;
ALTER TABLE "appointment_holds" ADD COLUMN "booked_for_area" TEXT;

ALTER TABLE "appointments" ADD COLUMN "booked_for_name" TEXT;
ALTER TABLE "appointments" ADD COLUMN "booked_for_phone" TEXT;
ALTER TABLE "appointments" ADD COLUMN "booked_for_governorate" TEXT;
ALTER TABLE "appointments" ADD COLUMN "booked_for_city" TEXT;
ALTER TABLE "appointments" ADD COLUMN "booked_for_area" TEXT;
