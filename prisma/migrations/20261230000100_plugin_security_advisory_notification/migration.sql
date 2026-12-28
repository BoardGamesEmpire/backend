-- #1099: tells server admins of a plugin release that says it fixes a security
-- problem.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE IF NOT EXISTS 'PluginSecurityAdvisory';
