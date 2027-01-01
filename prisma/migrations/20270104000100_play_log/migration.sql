-- #2010: a play's log, and the resource type a permission to remove an entry
-- from it is written against. An entry's round, side and player are named
-- through keys that carry the play, as a score part's are
-- (20270104000000_play_score_parts).
--
-- Hand-edited after generation, and one transaction, so a failure part way
-- leaves nothing behind. The new resource type is placed after `Play`, where
-- the models list it, and the CHECKs at the end are not in the models.
--
-- The three keys to a round, a side and a player refuse a delete. Deleting the
-- play still takes its entries with them: the table's own key to `plays`
-- cascades, and Postgres runs a refusing key's check only after the
-- statement's own cascades, when the entries are gone too.
BEGIN;

-- CreateEnum
CREATE TYPE "play_log_kinds" AS ENUM ('Elimination', 'SideChange');

-- AlterEnum. Nothing below uses the new value, which a transaction can't do
-- before it commits.
ALTER TYPE "resource_types" ADD VALUE 'PlayLogEntry' AFTER 'Play';

-- CreateTable
CREATE TABLE "play_log_entries" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" "play_log_kinds",
    "text" TEXT,
    "round_id" TEXT,
    "side_id" TEXT,
    "player_id" TEXT,
    "occurred_at" TIMESTAMPTZ(3),
    "author_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_log_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "play_log_entries_play_id_position_id_idx" ON "play_log_entries"("play_id", "position", "id");

-- CreateIndex
CREATE INDEX "play_log_entries_author_id_idx" ON "play_log_entries"("author_id");

-- AddForeignKey
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_play_id_round_id_fkey" FOREIGN KEY ("play_id", "round_id") REFERENCES "play_rounds"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_play_id_side_id_fkey" FOREIGN KEY ("play_id", "side_id") REFERENCES "play_sides"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_play_id_player_id_fkey" FOREIGN KEY ("play_id", "player_id") REFERENCES "play_players"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- An entry says something: it has a kind, or text with more in it than white
-- space. `\S` and not `btrim`, which strips spaces and leaves tabs and line
-- breaks. The test for null is needed: a match against no text is null, and a
-- CHECK passes on null.
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_says_something"
  CHECK ("kind" IS NOT NULL OR ("text" IS NOT NULL AND "text" ~ '\S'));

-- Both kinds are about a player.
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_kind_names_player"
  CHECK ("kind" IS NULL OR "player_id" IS NOT NULL);

ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_side_change_names_side"
  CHECK ("kind" IS DISTINCT FROM 'SideChange' OR "side_id" IS NOT NULL);

-- Positions are counted from 0, as a list's entries are.
ALTER TABLE "play_log_entries" ADD CONSTRAINT "play_log_entries_position_not_negative" CHECK ("position" >= 0);

COMMIT;
