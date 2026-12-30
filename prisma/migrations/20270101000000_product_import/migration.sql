-- #1576: product imports.
--
-- Nothing here uses the new enum values, which a transaction cannot do with a
-- value it added.

-- AlterEnum: the value goes where the schema lists it, so ordering follows it.
ALTER TYPE "job_types" ADD VALUE 'ProductImport' AFTER 'GameImport';

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'ProductImported' AFTER 'WatchedExpansionImported';

-- AlterTable
ALTER TABLE "jobs" ADD COLUMN     "product_id" TEXT;

-- AlterTable: the games a product's DataGateway names, by role, so importing a
-- game can find the products already in the game catalog. The GIN indexes serve
-- that lookup (`plays_external_ids @> ARRAY[...]`).
ALTER TABLE "product_sources" ADD COLUMN     "plays_external_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "adds_external_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "supports_external_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "component_external_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable: when an import announced the product. No product has come from an
-- import yet, so there is nothing to fill in.
ALTER TABLE "product_sources" ADD COLUMN     "announced_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "product_sources_plays_external_ids_idx" ON "product_sources" USING GIN ("plays_external_ids");

-- CreateIndex
CREATE INDEX "product_sources_adds_external_ids_idx" ON "product_sources" USING GIN ("adds_external_ids");

-- CreateIndex
CREATE INDEX "product_sources_supports_external_ids_idx" ON "product_sources" USING GIN ("supports_external_ids");

-- CreateIndex
CREATE INDEX "product_sources_component_external_ids_idx" ON "product_sources" USING GIN ("component_external_ids");

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
