-- #2011: play notes, and the resource type their permissions are written
-- against. A note is one person's own words about a play. It is private until
-- its author shares it, and it outlives the play and the side it was shared
-- with.
--
-- Hand-edited after generation, and one transaction, so a failure part way
-- leaves nothing behind. Three things here are not in the models:
--
-- 1. The new resource type is placed after `PlayLogEntry`, where the models
--    list it.
-- 2. Two keys clear one column of the two they are on when the row they point
--    at is deleted. Without a column list, SET NULL clears every column of its
--    key. Deleting a play would then try to clear the note's game too, which is
--    required, so a play with a note on it could never be deleted. Deleting a
--    side would take its notes off their play. The lists need Postgres 15, as
--    NULLS NOT DISTINCT already does (20270104000000_play_score_parts).
-- 3. The CHECKs at the end.
--
-- Deleting a play can leave a note's `side_id` set beside a `play_id` that is
-- null: whichever key acts first, a key with a null in it is not followed. So a
-- note is private once its play is gone, whatever `sharing` and `side_id` say.
BEGIN;

-- CreateEnum
CREATE TYPE "play_note_sharing_levels" AS ENUM ('Private', 'Side', 'People', 'Audience');

-- AlterEnum. Nothing below uses the new value, which a transaction can't do
-- before it commits.
ALTER TYPE "resource_types" ADD VALUE 'PlayNote' AFTER 'PlayLogEntry';

-- CreateTable
CREATE TABLE "play_notes" (
    "id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "sharing" "play_note_sharing_levels" NOT NULL DEFAULT 'Private',
    "platform_game_id" TEXT NOT NULL,
    "play_id" TEXT,
    "side_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "play_notes_author_id_platform_game_id_idx" ON "play_notes"("author_id", "platform_game_id");

-- CreateIndex
CREATE INDEX "play_notes_play_id_idx" ON "play_notes"("play_id");

-- CreateIndex
CREATE INDEX "play_notes_side_id_idx" ON "play_notes"("side_id");

-- CreateIndex. What a note's key to its play references.
CREATE UNIQUE INDEX "plays_id_platform_game_id_key" ON "plays"("id", "platform_game_id");

-- AddForeignKey
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_platform_game_id_fkey" FOREIGN KEY ("platform_game_id") REFERENCES "platform_games"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey. The column list is by hand: the note keeps its game.
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_play_id_platform_game_id_fkey" FOREIGN KEY ("play_id", "platform_game_id") REFERENCES "plays"("id", "platform_game_id") ON DELETE SET NULL ("play_id") ON UPDATE CASCADE;

-- AddForeignKey. The column list is by hand: the note keeps its play.
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_play_id_side_id_fkey" FOREIGN KEY ("play_id", "side_id") REFERENCES "play_sides"("play_id", "id") ON DELETE SET NULL ("side_id") ON UPDATE NO ACTION;

-- A note has text with more in it than white space. `\S` and not `btrim`, which
-- strips spaces and leaves tabs and line breaks.
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_says_something" CHECK ("text" ~ '\S');

-- Only a note shared with a side names one. The side can be missing from a note
-- that says it is shared with one, because the side can be deleted.
ALTER TABLE "play_notes" ADD CONSTRAINT "play_notes_side_only_when_shared_with_it"
  CHECK ("side_id" IS NULL OR "sharing" = 'Side');

COMMIT;
