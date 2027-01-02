-- #927: the ids an item has at other upstreams, as the DataGateway of each link
-- last sent them, so an import finds the game another DataGateway already
-- brought. They are rows, not JSON, because the match looks them up by
-- upstream and id.
--
-- They replace "store_identifiers", which nothing ever wrote. Games imported
-- before this have none until they are imported again.
--
-- In one transaction, because Prisma does not make a migration file atomic.
BEGIN;

-- AlterTable
ALTER TABLE "game_sources" DROP COLUMN "store_identifiers";

-- CreateTable
CREATE TABLE "game_cross_references" (
    "id" TEXT NOT NULL,
    "game_source_id" TEXT NOT NULL,
    "upstream" "upstreams" NOT NULL,
    "item_id" TEXT NOT NULL,

    CONSTRAINT "game_cross_references_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "game_cross_references_upstream_item_id_idx" ON "game_cross_references"("upstream", "item_id");

-- CreateIndex
CREATE UNIQUE INDEX "game_cross_references_game_source_id_upstream_item_id_key" ON "game_cross_references"("game_source_id", "upstream", "item_id");

-- AddForeignKey
ALTER TABLE "game_cross_references" ADD CONSTRAINT "game_cross_references_game_source_id_fkey" FOREIGN KEY ("game_source_id") REFERENCES "game_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
