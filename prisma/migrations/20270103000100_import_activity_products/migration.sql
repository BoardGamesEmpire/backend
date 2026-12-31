-- Import activity lists products as well as games (#2062).
--
-- In one transaction, because Prisma does not make a migration file atomic.

BEGIN;

-- AlterTable
ALTER TABLE "import_activities" ALTER COLUMN "game_id" DROP NOT NULL,
ADD COLUMN     "product_id" TEXT;

-- An entry has one title, whichever of the two it names.
ALTER TABLE "import_activities" RENAME COLUMN "game_title" TO "title";

-- AddForeignKey
ALTER TABLE "import_activities" ADD CONSTRAINT "import_activities_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- An entry names a game or a product, never both and never neither. Prisma
-- can't declare a check constraint, so it lives only here.
ALTER TABLE "import_activities" ADD CONSTRAINT "import_activities_one_target" CHECK (num_nonnulls("game_id", "product_id") = 1);

COMMIT;
