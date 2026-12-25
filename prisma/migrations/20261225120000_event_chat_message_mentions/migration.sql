-- #1954: a chat message stores the ids of the users it mentions, so that
-- reading history parses no Markdown. A send, an edit and a delete write them
-- from here on, and this fills them for the messages already there, from the
-- mentions their text spells, each once, in the order it first names them.
-- It reads no Markdown, so it counts an id that code spells too. The next edit
-- that changes such a message's text corrects it. `revision` and `updated_at`
-- stay as they are: no message has changed.
--
-- One transaction, so that no message is left with the column and no ids.

BEGIN;

-- AlterTable
ALTER TABLE "event_chat_messages" ADD COLUMN     "mentioned_user_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

UPDATE "event_chat_messages" AS m
SET "mentioned_user_ids" = named.ids
FROM (
  SELECT t.id, array_agg(t.user_id ORDER BY t.place) AS ids
  FROM (
    SELECT e.id, r.found[1] AS user_id, min(r.place) AS place
    FROM "event_chat_messages" AS e,
      regexp_matches(e.body, '<@([A-Za-z0-9]{1,64})>', 'g') WITH ORDINALITY AS r(found, place)
    WHERE e.deleted_at IS NULL
    GROUP BY e.id, r.found[1]
  ) AS t
  GROUP BY t.id
) AS named
WHERE m.id = named.id;

COMMIT;
