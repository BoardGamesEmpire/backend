-- #1171: an attendee whose event role someone else changed is told. Postgres can
-- add an enum value inside the migration's transaction, but can't use it there,
-- and nothing here does.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'EventRoleChanged';
