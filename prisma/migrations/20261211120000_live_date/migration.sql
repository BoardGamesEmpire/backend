-- (1747): a date's live facts, and how long a live date lasts. A date is live
-- from `opened_at` until it ends, by a host or on its own, and a reopening
-- clears the end. Each user column is emptied if the account is deleted, and
-- the date stays.

-- AlterTable
ALTER TABLE "event_occurrences" ADD COLUMN     "ended_at" TIMESTAMPTZ(3),
ADD COLUMN     "ended_by_id" TEXT,
ADD COLUMN     "opened_at" TIMESTAMPTZ(3),
ADD COLUMN     "opened_by_id" TEXT,
ADD COLUMN     "reopened_at" TIMESTAMPTZ(3),
ADD COLUMN     "reopened_by_id" TEXT;

-- AlterTable
ALTER TABLE "system_settings" ADD COLUMN     "live_date_auto_end_hours" INTEGER NOT NULL DEFAULT 12;

-- AddForeignKey
ALTER TABLE "event_occurrences" ADD CONSTRAINT "event_occurrences_opened_by_id_fkey" FOREIGN KEY ("opened_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_occurrences" ADD CONSTRAINT "event_occurrences_ended_by_id_fkey" FOREIGN KEY ("ended_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_occurrences" ADD CONSTRAINT "event_occurrences_reopened_by_id_fkey" FOREIGN KEY ("reopened_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The PATCH bounds the length, and the constraint holds every other writer to
-- the same range: a seed, a script, or SQL. At or below zero a live date would
-- read as ended the moment it opened, and past three days a date left open
-- would stay live well after the night. 1 and 72 must match
-- LIVE_DATE_AUTO_END_HOURS in
-- libs/api/system-settings/src/lib/dto/update-system-settings.dto.ts.
-- Prisma cannot express CHECK constraints in the schema, so this is written
-- here by hand.

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_live_date_auto_end_hours_range"
  CHECK ("live_date_auto_end_hours" BETWEEN 1 AND 72);
