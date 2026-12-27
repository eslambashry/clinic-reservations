-- The patient's number at the clinic that day (File 12 Part 62). Additive, no rewrite.
SET lock_timeout = '5s';
ALTER TABLE "appointment_slots" ADD COLUMN "visit_number" INTEGER;
