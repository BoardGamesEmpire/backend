-- #1097: the plugin registries a server reads from, and the guard that keeps
-- the official one.
--
-- Since Prisma 7.4, migrate deploy commits each statement on its own
-- (prisma/prisma#30640), so a run that is cut off part way leaves the
-- statements before the cut applied. Every statement below is repeatable, so a
-- retry finishes the migration.

-- CreateTable
CREATE TABLE IF NOT EXISTS "plugin_registry_sources" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "index_url" TEXT NOT NULL,
    "official" BOOLEAN NOT NULL DEFAULT false,
    "registry_schema_version" INTEGER,
    "last_fetched_at" TIMESTAMPTZ(3),
    "last_fetch_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plugin_registry_sources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "plugin_registry_sources_slug_key" ON "plugin_registry_sources"("slug");

-- The official registry is the one every server has, and it cannot be removed.
-- A boot seed restores its fields, but nothing would stop a delete: no route
-- deletes a registry source yet (#1101 adds them), so the guard lives here,
-- where it holds for a route, a console and a script alike. A trigger does not
-- fire on TRUNCATE: the table is preserved by the e2e sweep, so nothing
-- truncates it.
CREATE OR REPLACE FUNCTION refuse_official_registry_source_delete()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.official THEN
    RAISE EXCEPTION 'The official registry cannot be removed'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'plugin_registry_sources_official_kept';
  END IF;

  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS plugin_registry_sources_official_kept ON "plugin_registry_sources";

CREATE TRIGGER plugin_registry_sources_official_kept
  BEFORE DELETE ON "plugin_registry_sources"
  FOR EACH ROW EXECUTE FUNCTION refuse_official_registry_source_delete();
