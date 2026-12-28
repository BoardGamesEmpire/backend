-- A plugin can accept release channels on top of the set that applies to it
-- (#1099). Empty, the default, adds none.
ALTER TABLE "plugins" ADD COLUMN IF NOT EXISTS "extra_release_channels" "PluginReleaseChannel"[] NOT NULL DEFAULT ARRAY[]::"PluginReleaseChannel"[];
