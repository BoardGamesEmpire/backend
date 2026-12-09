-- The execution mode is worked out on read and never stored (#197). The column
-- becomes an admin-only override, null until an admin sets one (#579), and the
-- enum value `Worker` is renamed to say what it is.
ALTER TYPE "PluginExecutionMode" RENAME VALUE 'Worker' TO 'SeparateProcess';

-- AlterTable
ALTER TABLE "plugins" DROP COLUMN "execution_mode",
ADD COLUMN     "execution_mode_override" "PluginExecutionMode";
