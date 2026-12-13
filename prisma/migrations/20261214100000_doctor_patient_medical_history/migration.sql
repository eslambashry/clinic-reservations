CREATE TABLE "doctor_patient_medical_history" (
    "id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "payload" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "doctor_patient_medical_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "doctor_patient_medical_history_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "doctor_patient_medical_history_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "doctor_med_history_scope_order_idx"
  ON "doctor_patient_medical_history"("doctor_id", "patient_id", "deleted_at", "created_at", "id");
CREATE INDEX "doctor_med_history_patient_idx"
  ON "doctor_patient_medical_history"("patient_id");
