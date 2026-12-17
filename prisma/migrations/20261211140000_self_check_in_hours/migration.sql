-- #1748: how long before a date starts an attendee can check themselves in to
-- it while nobody has opened it. Their check-in makes the date live.

-- AlterTable
ALTER TABLE "system_settings" ADD COLUMN     "self_check_in_hours_before_start" INTEGER NOT NULL DEFAULT 2;

-- The PATCH bounds the hours, and the constraint holds every other writer to
-- the same range: a seed, a script, or SQL. Below zero an attendee could
-- check in only after the start had passed by that much, and past 12 one
-- arrival could start the night earlier than a host may open the date
-- (#1747). 0 and 12 must match SELF_CHECK_IN_HOURS_BEFORE_START in
-- libs/api/system-settings/src/lib/dto/update-system-settings.dto.ts.
-- Prisma cannot express CHECK constraints in the schema, so this is written
-- here by hand.

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_self_check_in_hours_before_start_range"
  CHECK ("self_check_in_hours_before_start" BETWEEN 0 AND 12);
