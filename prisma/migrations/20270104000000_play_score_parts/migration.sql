-- #2009: a play's scores by round, category and player. Rounds and categories
-- are rows on the play, and a score part or a round result points at them, and
-- at its side and its player, through keys that carry the play, as a player's
-- key to their side does (20261227120000_play_sides_and_sittings).
--
-- Hand-edited after generation, and one transaction, so a failure part way
-- leaves nothing behind. Two things here are not in the models:
--
-- 1. The index that gives a cell one value is NULLS NOT DISTINCT. Most parts
--    leave out a player, a round or a category, and a plain unique index lets
--    null repeat, so a side could hold any number of parts for its whole play.
-- 2. The CHECKs at the end.
--
-- Three keys refuse a delete: a side with a part or a round result, and a
-- sitting a round began in. Deleting the play still takes all of them. Every
-- table below has a key of its own to `plays` that cascades, and Postgres runs
-- a refusing key's check only after the statement's own cascades, when the
-- rows it would find are gone too.
BEGIN;

-- CreateEnum
CREATE TYPE "play_score_measures" AS ENUM ('Score', 'Time');

-- CreateTable
CREATE TABLE "play_round_results" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "side_id" TEXT NOT NULL,
    "outcome" "play_outcomes" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_round_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_rounds" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT,
    "sitting_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_rounds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_score_categories" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_score_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_score_parts" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "side_id" TEXT NOT NULL,
    "player_id" TEXT,
    "round_id" TEXT,
    "category_id" TEXT,
    "measure" "play_score_measures" NOT NULL DEFAULT 'Score',
    "value" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_score_parts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "play_round_results_play_id_idx" ON "play_round_results"("play_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_round_results_round_id_side_id_key" ON "play_round_results"("round_id", "side_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_rounds_play_id_id_key" ON "play_rounds"("play_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "play_rounds_play_id_number_key" ON "play_rounds"("play_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "play_score_categories_play_id_id_key" ON "play_score_categories"("play_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "play_score_categories_play_id_name_key" ON "play_score_categories"("play_id", "name");

-- CreateIndex
CREATE INDEX "play_score_parts_play_id_idx" ON "play_score_parts"("play_id");

-- CreateIndex, with NULLS NOT DISTINCT added: one value for each side, player,
-- round, category and measure, where a missing one counts as a value.
CREATE UNIQUE INDEX "play_score_parts_cell_key" ON "play_score_parts"("side_id", "player_id", "round_id", "category_id", "measure") NULLS NOT DISTINCT;

-- AddForeignKey
ALTER TABLE "play_round_results" ADD CONSTRAINT "play_round_results_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_round_results" ADD CONSTRAINT "play_round_results_play_id_round_id_fkey" FOREIGN KEY ("play_id", "round_id") REFERENCES "play_rounds"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_round_results" ADD CONSTRAINT "play_round_results_play_id_side_id_fkey" FOREIGN KEY ("play_id", "side_id") REFERENCES "play_sides"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_rounds" ADD CONSTRAINT "play_rounds_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_rounds" ADD CONSTRAINT "play_rounds_play_id_sitting_id_fkey" FOREIGN KEY ("play_id", "sitting_id") REFERENCES "play_sittings"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_score_categories" ADD CONSTRAINT "play_score_categories_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_play_id_side_id_fkey" FOREIGN KEY ("play_id", "side_id") REFERENCES "play_sides"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_play_id_player_id_fkey" FOREIGN KEY ("play_id", "player_id") REFERENCES "play_players"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_play_id_round_id_fkey" FOREIGN KEY ("play_id", "round_id") REFERENCES "play_rounds"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_play_id_category_id_fkey" FOREIGN KEY ("play_id", "category_id") REFERENCES "play_score_categories"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rounds are numbered from 1, as the game counts them.
ALTER TABLE "play_rounds" ADD CONSTRAINT "play_rounds_number_positive" CHECK ("number" >= 1);

-- Positions are counted from 0, as a list's entries are.
ALTER TABLE "play_score_categories" ADD CONSTRAINT "play_score_categories_position_not_negative" CHECK ("position" >= 0);

-- A score can be below zero. A time, in seconds, can't.
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_time_not_negative"
  CHECK ("measure" <> 'Time' OR "value" >= 0);

-- A total of parts has to be a number. This refuses NaN as well as the two
-- infinities: Postgres sorts NaN above Infinity.
ALTER TABLE "play_score_parts" ADD CONSTRAINT "play_score_parts_value_finite"
  CHECK ("value" > '-Infinity' AND "value" < 'Infinity');

COMMIT;
