-- #1097: the plugin release channels a server accepts, and the enum the plugin
-- update check records its channel in.
--
-- Since Prisma 7.4, migrate deploy commits each statement on its own
-- (prisma/prisma#30640), so a run that is cut off part way leaves the
-- statements before the cut applied. Nothing here can fail on existing data:
-- the column is new, NOT NULL and defaults to Stable, so the CHECK on it holds
-- for every row. Each statement is repeatable all the same, so a retry of a
-- cut-off run finishes the migration.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PluginReleaseChannel" AS ENUM ('Dev', 'Beta', 'Stable');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable
ALTER TABLE "system_settings" ADD COLUMN IF NOT EXISTS "plugin_release_channels" "PluginReleaseChannel"[] NOT NULL DEFAULT ARRAY['Stable']::"PluginReleaseChannel"[];

-- The latest known channel was free text. Nothing writes it yet (#1099), so
-- every row is null and the conversion has nothing to read. On a rerun the
-- column is already the enum, hence the cast to text before lower().
ALTER TABLE "plugins" ALTER COLUMN "latest_known_channel" TYPE "PluginReleaseChannel"
  USING (CASE lower("latest_known_channel"::text) WHEN 'dev' THEN 'Dev' WHEN 'beta' THEN 'Beta' WHEN 'stable' THEN 'Stable' END)::"PluginReleaseChannel";

-- A server accepts at least one release channel. An enabled channel may have
-- no releases, but an empty set would offer nothing, and the settings PATCH
-- refuses it; this refuses a write that skips the PATCH.
ALTER TABLE "system_settings" DROP CONSTRAINT IF EXISTS "system_settings_plugin_release_channels_not_empty";
ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_plugin_release_channels_not_empty" CHECK (cardinality("plugin_release_channels") >= 1);
