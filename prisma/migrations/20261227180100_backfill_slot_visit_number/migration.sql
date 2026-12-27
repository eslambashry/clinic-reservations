-- Number the slots that already exist, from today on (File 12 Part 62). A separate file, so the
-- exclusive lock of ADD COLUMN is not held while rows are updated.
-- Safe to run again: a slot always gets the same number, and numbered ones are not touched.
-- Run it once more after the new worker is live, for days an old worker generated in between.
UPDATE "appointment_slots" AS s
SET "visit_number" = n."visit_number"
FROM (
  SELECT
    day_slot."id",
    ROW_NUMBER() OVER (
      PARTITION BY day_slot."doctor_clinic_affiliation_id", (day_slot."start_at" AT TIME ZONE day_slot."tz")::date
      ORDER BY day_slot."start_at"
    ) AS "visit_number"
  FROM (
    SELECT slot."id", slot."doctor_clinic_affiliation_id", slot."start_at", COALESCE(tz."name", 'Africa/Cairo') AS "tz"
    FROM "appointment_slots" slot
    JOIN "doctor_clinic_affiliations" a ON a."id" = slot."doctor_clinic_affiliation_id"
    JOIN "clinic_branches" b ON b."id" = a."clinic_branch_id"
    LEFT JOIN pg_timezone_names tz ON tz."name" = b."iana_timezone"
    WHERE slot."start_at" >= now() - INTERVAL '2 days'
  ) AS day_slot
  -- Whole local days only: a day cut by the range above would be numbered from the wrong slot.
  WHERE (day_slot."start_at" AT TIME ZONE day_slot."tz")::date >= (now() AT TIME ZONE day_slot."tz")::date
) AS n
WHERE s."id" = n."id" AND s."visit_number" IS NULL;
