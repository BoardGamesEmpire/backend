-- A process that loads a plugin's category but can't run it says why on its
-- plugin load record, so the inventory can report it (#197).

-- CreateEnum
CREATE TYPE "PluginNotRunningReason" AS ENUM ('SeparateProcessUnavailable');

-- AlterTable
ALTER TABLE "plugin_process_loads" ADD COLUMN     "not_running_reason" "PluginNotRunningReason";
