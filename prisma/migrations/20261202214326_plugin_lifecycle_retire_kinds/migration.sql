-- Retire the lifecycle event kinds that recorded a stored state rather than
-- a cause (#1153): Enabled, Disabled, GrantCreated, GrantRejected and
-- GrantRevoked. Hand-edited after generation: their rows are deleted before
-- the type swap, which would otherwise fail on a value the new type lacks.
--
-- The rows are deleted, not relabelled. Their payloads do not meet the
-- contract of the kinds that replace them: a consent act left several
-- GrantCreated rows, one permission each, where a ConsentGiven row lists the
-- whole act. Nothing is deployed, so no history is lost.

-- AlterEnum
BEGIN;
DELETE FROM "plugin_lifecycle_events" WHERE "event" IN ('Enabled', 'Disabled', 'GrantCreated', 'GrantRejected', 'GrantRevoked');
CREATE TYPE "PluginLifecycleEventType_new" AS ENUM ('Installed', 'Uninstalled', 'ConfigUpdated', 'UpdateCheckCompleted', 'UpdatePending', 'UpdateApproved', 'UpdateRejected', 'LoadFailed', 'ReconsentRequested', 'ConsentGiven', 'ConsentRefused', 'UnitSwitchedOn', 'UnitSwitchedOff', 'Updated');
ALTER TABLE "plugin_lifecycle_events" ALTER COLUMN "event" TYPE "PluginLifecycleEventType_new" USING ("event"::text::"PluginLifecycleEventType_new");
ALTER TYPE "PluginLifecycleEventType" RENAME TO "PluginLifecycleEventType_old";
ALTER TYPE "PluginLifecycleEventType_new" RENAME TO "PluginLifecycleEventType";
DROP TYPE "public"."PluginLifecycleEventType_old";
COMMIT;
