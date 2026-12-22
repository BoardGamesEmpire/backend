-- #1095: each received plugin artifact keeps what the advisory check of its
-- lockfile's dependencies came to.
--
-- Since Prisma 7.4, migrate deploy commits each statement on its own
-- (prisma/prisma#30640), so a run that is cut off part way leaves the
-- statements before the cut applied. Each statement is repeatable, so a retry
-- of a cut-off run finishes the migration.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PluginAdvisoryOutcome" AS ENUM ('Checked', 'NoLockfile', 'NothingToCheck', 'Failed');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PluginAdvisoryFailure" AS ENUM ('LockfileUnreadable', 'BlockedByPolicy', 'Unreachable', 'Timeout', 'UpstreamStatus', 'MalformedAnswer');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Artifacts already waiting have no result, and a row can't say that it was
-- never checked, so they are deleted. They expire within 7 days anyway, and a
-- server admin who still wants one posts it again. One statement under one
-- lock: no row can arrive between the delete and the columns, and a rerun finds
-- the columns there and deletes nothing.
-- AlterTable
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = '"plugin_artifacts"'::regclass AND attname = 'advisory_outcome' AND NOT attisdropped
  ) THEN
    LOCK TABLE "plugin_artifacts" IN ACCESS EXCLUSIVE MODE;
    DELETE FROM "plugin_artifacts";
    ALTER TABLE "plugin_artifacts"
      ADD COLUMN "advisory_outcome" "PluginAdvisoryOutcome" NOT NULL,
      ADD COLUMN "advisory_checked_at" TIMESTAMPTZ(3) NOT NULL,
      ADD COLUMN "advisory_completed_at" TIMESTAMPTZ(3),
      ADD COLUMN "advisory_failure" "PluginAdvisoryFailure",
      ADD COLUMN "advisory_upstream_status" INTEGER,
      ADD COLUMN "advisory_findings" JSONB;
  END IF;
END $$;

-- A failure reason exactly when the check failed.
ALTER TABLE "plugin_artifacts" DROP CONSTRAINT IF EXISTS "plugin_artifacts_advisory_failure_when_failed";
ALTER TABLE "plugin_artifacts" ADD CONSTRAINT "plugin_artifacts_advisory_failure_when_failed" CHECK (("advisory_outcome" = 'Failed') = ("advisory_failure" IS NOT NULL));

-- A completed result is the last one that completed. Without its time, a check
-- that began before it could replace it.
ALTER TABLE "plugin_artifacts" DROP CONSTRAINT IF EXISTS "plugin_artifacts_advisory_completed_at_when_completed";
ALTER TABLE "plugin_artifacts" ADD CONSTRAINT "plugin_artifacts_advisory_completed_at_when_completed" CHECK ("advisory_outcome" = 'Failed' OR "advisory_completed_at" IS NOT DISTINCT FROM "advisory_checked_at");

-- Findings exactly when npm was asked and answered, so "none found" is never
-- read from a check that did not happen.
ALTER TABLE "plugin_artifacts" DROP CONSTRAINT IF EXISTS "plugin_artifacts_advisory_findings_when_checked";
ALTER TABLE "plugin_artifacts" ADD CONSTRAINT "plugin_artifacts_advisory_findings_when_checked" CHECK (("advisory_outcome" = 'Checked') = ("advisory_findings" IS NOT NULL));

-- A stored JSON null counts as IS NOT NULL, so the type is checked as well.
ALTER TABLE "plugin_artifacts" DROP CONSTRAINT IF EXISTS "plugin_artifacts_advisory_findings_array";
ALTER TABLE "plugin_artifacts" ADD CONSTRAINT "plugin_artifacts_advisory_findings_array" CHECK ("advisory_findings" IS NULL OR jsonb_typeof("advisory_findings") = 'array');

-- A status exactly when npm answered with an error status.
ALTER TABLE "plugin_artifacts" DROP CONSTRAINT IF EXISTS "plugin_artifacts_advisory_upstream_status";
ALTER TABLE "plugin_artifacts" ADD CONSTRAINT "plugin_artifacts_advisory_upstream_status" CHECK (("advisory_failure" IS NOT DISTINCT FROM 'UpstreamStatus') = ("advisory_upstream_status" IS NOT NULL));
