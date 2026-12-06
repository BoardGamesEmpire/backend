-- #1645: a staged plugin update, an activation that asks nothing and an
-- activation that leaves a consent unit in review pending each notify the
-- unit's people. Postgres can add an enum value inside the migration's
-- transaction, but can't use it there, and nothing here does.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'PluginUpdateStaged';
ALTER TYPE "notification_types" ADD VALUE 'PluginUpdateActivated';
ALTER TYPE "notification_types" ADD VALUE 'PluginReviewPending';
