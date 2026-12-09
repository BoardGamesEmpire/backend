-- A server admin setting or clearing a plugin's execution mode override is a
-- lifecycle event of its own (#197, #579).

-- AlterEnum
ALTER TYPE "PluginLifecycleEventType" ADD VALUE 'ExecutionModeChanged';
