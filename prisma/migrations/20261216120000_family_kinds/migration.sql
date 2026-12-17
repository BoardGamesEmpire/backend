-- Families have two kinds, series and universe, and a family's identity is its
-- slug and kind (#1395). Hand-edited after generation: every family row is
-- deleted first, because families are rebuilt by re-importing and every IGDB
-- family id changes form ("franchise:<id>", "collection:<id>"). Nothing is
-- deployed, so no history is lost. The rows go in reference order:
-- game_families points at families, family_gateway_links cascades,
-- parent_family_id is SET NULL and publisher_id points outward. The index swap
-- runs in the same transaction, so a failure part way also rolls back the
-- deletes and the enum change.

-- AlterEnum
BEGIN;
DELETE FROM "game_families";
DELETE FROM "family_gateway_links";
DELETE FROM "families";
CREATE TYPE "family_types_new" AS ENUM ('Series', 'Universe');
ALTER TABLE "families" ALTER COLUMN "family_type" DROP DEFAULT;
ALTER TABLE "families" ALTER COLUMN "family_type" TYPE "family_types_new" USING ("family_type"::text::"family_types_new");
ALTER TYPE "family_types" RENAME TO "family_types_old";
ALTER TYPE "family_types_new" RENAME TO "family_types";
DROP TYPE "public"."family_types_old";

-- DropIndex
DROP INDEX "families_name_key";

-- DropIndex
DROP INDEX "families_slug_key";

-- CreateIndex
CREATE UNIQUE INDEX "families_slug_family_type_key" ON "families"("slug", "family_type");
COMMIT;
