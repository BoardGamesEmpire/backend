-- #2008: who can edit and see a play. Everything here is added, with the
-- defaults the models give, so a play already stored is open to the players who
-- accepted it, and nobody has accepted one yet.

-- CreateEnum
CREATE TYPE "play_editing_levels" AS ENUM ('Locked', 'Players', 'Everyone');

-- AlterTable
ALTER TABLE "event_policies" ADD COLUMN     "play_editing" "play_editing_levels" NOT NULL DEFAULT 'Players';

-- AlterTable
ALTER TABLE "play_players" ADD COLUMN     "accepted" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "plays" ADD COLUMN     "audience_limited" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "editing" "play_editing_levels" NOT NULL DEFAULT 'Players',
ADD COLUMN     "reach" "reach_types" NOT NULL DEFAULT 'Friends';

-- CreateTable
CREATE TABLE "play_editors" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "play_editors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "play_editors_user_id_idx" ON "play_editors"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_editors_play_id_user_id_key" ON "play_editors"("play_id", "user_id");

-- AddForeignKey
ALTER TABLE "play_editors" ADD CONSTRAINT "play_editors_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_editors" ADD CONSTRAINT "play_editors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
