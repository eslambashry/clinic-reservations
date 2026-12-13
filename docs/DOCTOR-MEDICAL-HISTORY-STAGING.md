# Doctor-authored history — staging rollout

## Product behavior

From the doctor's patient tab → selected patient → medical history under the patient card. List newest notes first (20 per page), add, edit and delete. A note is a title (1–120 characters) and clinical text (1–4,000 characters). It is not a prescription, diagnosis workflow, patient-entered record, or clinical summary shared with other practitioners.

All operations require a live DOCTOR role, a verified doctor and active accounts. The doctor must have a confirmed or attended appointment with this patient; a cancelled/no-show-only relationship is not sufficient. Entries are isolated by the doctor and patient IDs; even two doctors with a valid appointment for the same patient do not see each other's entries. Assistants, patients and unrelated accounts cannot read/write the records. The API never returns doctor IDs, other patient information or ciphertext.

Both title and note text use authenticated encryption. The audit records actor/action/IDs, never the text. Delete removes the ciphertext from the active database and retains the audit and ID tombstone. Backups are governed separately; do not describe deletion as immediate removal from all historical backups. Do not enable against real records until the organization approves retention, subject-access and deletion handling, including GCP data location.

## Deployment gates

1. Confirm GitHub staging commit for each repository and confirm that the expected GCP project, database, Cloud Run service and Flutter base URL are all staging (do not infer from names alone). Use fictitious users and notes only.
2. Run the existing staging migration workflow after verifying a staging backup. The migration adds an isolated table with no change to existing data. Do not run it on production. Prisma client regeneration is required before build.
3. Create a dedicated staging Secret Manager entry containing 32 cryptographically random bytes encoded in canonical Base64 and bind one explicit version to the API revision as `MEDICAL_HISTORY_ENCRYPTION_KEY_B64`. Do not copy a key from any other environment or record its value. Grant only the staging API identity access. Set `DOCTOR_MEDICAL_HISTORY_ENABLED=true` only on staging once the migration and secret are present. Restart/revise the staged service and verify the serving digest and traffic, then verify health. The feature defaults off and fails closed without the secret. The worker does not read the feature or need this secret.
4. The encrypted blob format is v1. Do not rotate the value in place: deploy a reviewed versioned decryption / re-encryption procedure before any rotation. Keep the first key version available for approved backup recovery until old encrypted records and backups have expired or been migrated.
5. Build the staging Android application with the same trusted signing key as the previous test build if delivering an in-place update. Verify on a clean test device or upgrade a disposable staging installation; never ask a user to uninstall a production app to fix a signing mismatch.
6. Smoke test with a synthetic doctor, another doctor who saw the same synthetic patient, and an assistant. Verify create, reload, edit, delete, stale-edit handling, other-doctor isolation, denied assistant and non-cached responses. Test small Android and large/text-scaled RTL viewports. Check only synthetic record IDs with audit/DB tools and never display a key or note content in logs.

Rollback: Turn off the feature and route back to the previous serving API revision; leave the additive migration and secret version intact. Do not drop the table or revoke the only key as a rollback. No data writes should be attempted against production for this release.
