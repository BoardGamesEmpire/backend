-- #1551: a chat message records who has been considered for a notification of
-- it, told or not, so that nobody is told of one message twice. For the
-- messages already there it is who they mention and the author of the message
-- they reply to, so that an edit of an old one tells neither. A repeated id
-- does no harm. A deleted message is left empty, as a delete leaves it.
-- `revision` and `updated_at` stay as they are: no message has changed.
--
-- One transaction, so that no message is left with the column and no record.

BEGIN;

-- AlterTable
ALTER TABLE "event_chat_messages" ADD COLUMN     "notify_considered_user_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

UPDATE "event_chat_messages" AS m
SET "notify_considered_user_ids" = array_remove(
  m."mentioned_user_ids" || (SELECT p."author_id" FROM "event_chat_messages" AS p WHERE p."id" = m."reply_to_id"),
  NULL
)
WHERE m."deleted_at" IS NULL
  AND (m."reply_to_id" IS NOT NULL OR cardinality(m."mentioned_user_ids") > 0);

COMMIT;
