-- #2012: play flags, and the resource type their permissions are written
-- against. A flag is what someone on a play says is wrong with what was
-- recorded, for whoever can edit the play to fix.
--
-- Hand-edited after generation, and one transaction, so a failure part way
-- leaves nothing behind. Two things here are not in the models: the new
-- resource type is placed after `Play`, where the models list it, and the CHECKs
-- at the end.
BEGIN;

-- CreateEnum
CREATE TYPE "play_flag_statuses" AS ENUM ('Open', 'Fixed', 'Dismissed');

-- AlterEnum. Nothing below uses the new value, which a transaction can't do
-- before it commits.
ALTER TYPE "resource_types" ADD VALUE 'PlayFlag' AFTER 'Play';

-- CreateTable
CREATE TABLE "play_flags" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "author_id" TEXT,
    "text" TEXT NOT NULL,
    "status" "play_flag_statuses" NOT NULL DEFAULT 'Open',
    "settled_by_id" TEXT,
    "settled_at" TIMESTAMPTZ(3),
    "dismissal_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_flags_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "play_flags_play_id_status_idx" ON "play_flags"("play_id", "status");

-- CreateIndex
CREATE INDEX "play_flags_author_id_idx" ON "play_flags"("author_id");

-- CreateIndex
CREATE INDEX "play_flags_settled_by_id_idx" ON "play_flags"("settled_by_id");

-- AddForeignKey
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_settled_by_id_fkey" FOREIGN KEY ("settled_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A flag has text with more in it than white space. `\S` and not `btrim`, which
-- strips spaces and leaves tabs and line breaks.
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_says_something" CHECK ("text" ~ '\S');

-- A flag says when it was settled exactly when it is settled.
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_settled_at_when_settled"
  CHECK (("status" = 'Open') = ("settled_at" IS NULL));

-- Nobody settled an open flag. Not the other way round: a settled flag loses the
-- name when that account is deleted.
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_settled_by_only_when_settled"
  CHECK ("status" <> 'Open' OR "settled_by_id" IS NULL);

-- Only a dismissal has a reason, which it doesn't need, and a reason says
-- something.
ALTER TABLE "play_flags" ADD CONSTRAINT "play_flags_reason_only_when_dismissed"
  CHECK ("dismissal_reason" IS NULL OR ("status" = 'Dismissed' AND "dismissal_reason" ~ '\S'));

COMMIT;
