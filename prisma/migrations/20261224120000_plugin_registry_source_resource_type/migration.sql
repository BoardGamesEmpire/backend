-- #1101: adding, changing and removing a registry source is audited under a
-- resource type of its own. No permission names it: the routes are gated on
-- managing plugins. The statement stands alone because Postgres can't use a new
-- enum value in the transaction that adds it.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE IF NOT EXISTS 'PluginRegistrySource';
