-- #933: the store a digital copy was bought from. A store is retired, never
-- deleted, so the foreign key restricts a delete rather than clearing the
-- copies that name it. That only digital copies name a store is the api's
-- rule, as the medium is the entry's.

-- AlterTable
ALTER TABLE "collection_copies" ADD COLUMN     "store_id" TEXT;

-- CreateIndex
CREATE INDEX "collection_copies_store_id_idx" ON "collection_copies"("store_id");

-- AddForeignKey
ALTER TABLE "collection_copies" ADD CONSTRAINT "collection_copies_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
