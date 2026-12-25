-- #1101: what a server admin decides about a registry source. It can be
-- switched off, can have its own set of release channels (empty follows the
-- server's set), and records who added it.
--
-- Since Prisma 7.4, migrate deploy commits each statement on its own
-- (prisma/prisma#30640), so a run that is cut off part way leaves the
-- statements before the cut applied. Every statement below is repeatable, so a
-- retry finishes the migration.

-- AlterTable
ALTER TABLE "plugin_registry_sources" ADD COLUMN IF NOT EXISTS "enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "plugin_registry_sources" ADD COLUMN IF NOT EXISTS "release_channels" "PluginReleaseChannel"[] NOT NULL DEFAULT ARRAY[]::"PluginReleaseChannel"[];
ALTER TABLE "plugin_registry_sources" ADD COLUMN IF NOT EXISTS "added_by_id" TEXT;
