-- #928: the longest an import waits for a throttled DataGateway, in hours.
--
-- The gateway worker delays a throttled fetch until the wait the DataGateway
-- asked for, and fails it once the waits since its first throttle would pass
-- this. 24 hours outlasts one daily-quota reset. A week is the longest an admin
-- can ask for: a job holds its row in Running that long.
--
-- 1..168 must match GATEWAY_THROTTLE_MAX_WAIT_HOURS in
-- libs/api/system-settings/src/lib/dto/update-system-settings.dto.ts. Prisma
-- cannot express CHECK constraints in the schema, so this one is written here
-- by hand (see prisma/models/system/system-setting.prisma).

-- AlterTable
ALTER TABLE "system_settings" ADD COLUMN "gateway_throttle_max_wait_hours" INTEGER NOT NULL DEFAULT 24;

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_gateway_throttle_max_wait_hours_range"
  CHECK ("gateway_throttle_max_wait_hours" BETWEEN 1 AND 168);
