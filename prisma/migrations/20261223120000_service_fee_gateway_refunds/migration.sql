-- Service-fee refunds go back to the card / e-wallet that paid (File 12 Part 59). Additive only.

-- The gateway's own transaction id, recorded when a payment is captured: Paymob refunds are keyed by it.
ALTER TABLE "payment_attempts" ADD COLUMN "gateway_transaction_id" TEXT;

-- Bookkeeping for the worker that sends refunds to the gateway.
ALTER TABLE "refunds" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "refunds" ADD COLUMN "completed_at" TIMESTAMPTZ(6);
ALTER TABLE "refunds" ADD COLUMN "gateway_refund_reference" TEXT;
ALTER TABLE "refunds" ADD COLUMN "last_error" TEXT;
ALTER TABLE "refunds" ADD COLUMN "next_attempt_at" TIMESTAMPTZ(6);

CREATE INDEX "refunds_status_next_attempt_at_idx" ON "refunds"("status", "next_attempt_at");
CREATE INDEX "refunds_payment_intent_id_idx" ON "refunds"("payment_intent_id");

-- "My payments" reads one patient's intents, newest first.
CREATE INDEX "payment_intents_payer_user_id_created_at_idx" ON "payment_intents"("payer_user_id", "created_at");
