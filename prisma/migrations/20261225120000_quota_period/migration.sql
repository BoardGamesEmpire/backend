-- #1934: a rolling quota carries the period it counts over, so an admin can
-- choose it. It is null on a total, which has no period. The two invite quotas
-- counted the last 24 hours and said so in their names; they keep that period
-- and lose "daily" from the name.
--
-- One transaction, because migrate deploy commits each statement on its own
-- (prisma/prisma#30640), and a rename without its period would leave a quota
-- on the default instead of the one it had.

BEGIN;

-- CreateEnum
CREATE TYPE "quota_periods" AS ENUM ('Day', 'Week', 'ThirtyDays');

-- AlterTable
ALTER TABLE "quotas" ADD COLUMN "period" "quota_periods";

UPDATE "quotas" SET "resource" = 'household_invite_count', "period" = 'Day' WHERE "resource" = 'household_invite_daily_count';
UPDATE "quotas" SET "resource" = 'event_invite_count', "period" = 'Day' WHERE "resource" = 'event_invite_daily_count';

COMMIT;
