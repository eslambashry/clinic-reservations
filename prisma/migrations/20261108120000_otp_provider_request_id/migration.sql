-- File 12 Part 56: Authlie generates and verifies OTP codes itself and never
-- returns them, so an Authlie-started request stores Authlie's request id
-- instead of a code hash. code_hash stays set for the dev logging provider.
-- Additive and safe on existing rows (all keep their hash, provider id NULL).
ALTER TABLE "otp_requests" ALTER COLUMN "code_hash" DROP NOT NULL;
ALTER TABLE "otp_requests" ADD COLUMN "provider_request_id" TEXT;
