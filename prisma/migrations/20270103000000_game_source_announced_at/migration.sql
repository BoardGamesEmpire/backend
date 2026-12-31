-- When an import announced a game as new to the game catalog (#2069).
--
-- Every game link already here counts as announced, when it was made: a null
-- one is announced by the next import of its game, which for these would be a
-- re-import, long after the game came.
--
-- In one transaction, because Prisma does not make a migration file atomic.

BEGIN;

-- AlterTable
ALTER TABLE "game_sources" ADD COLUMN     "announced_at" TIMESTAMPTZ(3);

UPDATE "game_sources" SET "announced_at" = "created_at";

COMMIT;
