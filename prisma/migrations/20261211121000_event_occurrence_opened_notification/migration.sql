-- #1747: a host's open of a date tells the attendees attending. Postgres can
-- add an enum value inside the migration's transaction, but can't use it
-- there, and nothing here does.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'EventOccurrenceOpened';
