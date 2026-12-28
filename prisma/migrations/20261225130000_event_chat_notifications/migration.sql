-- #1551: a mention in an event chat notifies the person mentioned, and a reply
-- notifies the author of the message replied to. Postgres can add an enum value
-- inside the migration's transaction, but can't use it there, and nothing here
-- does.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'EventChatMention';
ALTER TYPE "notification_types" ADD VALUE 'EventChatReply';
