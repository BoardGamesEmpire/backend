-- What the update check leaves on a plugin, besides the version, the release
-- channel and the security advisory it already kept (#1099).
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "latest_known_url" TEXT;
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "latest_known_sha256" TEXT;
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "latest_known_registry_slug" TEXT;
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "latest_known_release_notes" TEXT;
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "latest_known_bge_compat" TEXT;
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "known_advisories" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "update_check_problems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
