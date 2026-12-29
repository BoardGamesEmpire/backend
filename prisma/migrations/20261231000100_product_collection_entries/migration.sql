-- A collection entry or a list entry can name a product instead of a game, and
-- a copy or a list entry can name one version of that product (#1573). Existing
-- rows all name a game, so nothing is backfilled.

-- AlterTable
ALTER TABLE "collection_copies" ADD COLUMN     "product_version_id" TEXT;

-- AlterTable
ALTER TABLE "game_collections" ADD COLUMN     "product_id" TEXT,
ALTER COLUMN "platform_game_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "list_entries" ADD COLUMN     "product_id" TEXT,
ADD COLUMN     "product_version_id" TEXT;

-- CreateIndex
CREATE INDEX "collection_copies_product_version_id_idx" ON "collection_copies"("product_version_id");

-- CreateIndex
CREATE INDEX "game_collections_product_id_idx" ON "game_collections"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "game_collections_user_id_product_id_medium_key" ON "game_collections"("user_id", "product_id", "medium");

-- CreateIndex
CREATE INDEX "list_entries_product_id_idx" ON "list_entries"("product_id");

-- CreateIndex
CREATE INDEX "list_entries_product_version_id_idx" ON "list_entries"("product_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "list_entries_list_id_product_id_key" ON "list_entries"("list_id", "product_id");

-- AddForeignKey
ALTER TABLE "collection_copies" ADD CONSTRAINT "collection_copies_product_version_id_fkey" FOREIGN KEY ("product_version_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_collections" ADD CONSTRAINT "game_collections_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_product_version_id_fkey" FOREIGN KEY ("product_version_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Prisma can't express CHECK constraints or triggers, so the rest is written by
-- hand (#1573).

-- An entry names one thing: a platform game or a product, never both and never
-- neither.
ALTER TABLE "game_collections" ADD CONSTRAINT "game_collections_one_target" CHECK (num_nonnulls("platform_game_id", "product_id") = 1);

-- A product isn't played, so its entry has no play history and no "play again".
ALTER TABLE "game_collections" ADD CONSTRAINT "game_collections_product_has_no_play_stats" CHECK (
  "product_id" IS NULL OR num_nonnulls("play_count", "play_again", "last_played") = 0);

-- A list entry names a game, a platform game or a product.
ALTER TABLE "list_entries" DROP CONSTRAINT "list_entries_one_target";
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_one_target" CHECK (num_nonnulls("game_id", "platform_game_id", "product_id") = 1);

-- An entry names the product itself. A version is named beside it, on the copy
-- or the list entry, so one product can't be owned under two ids. A product's
-- parent is set when it is made and never changed, so checking the entry's own
-- writes is enough. The trigger names itself as the constraint that failed.
CREATE FUNCTION assert_entry_product_is_not_version()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.product_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM products AS p
    WHERE p.id = NEW.product_id
      AND p.parent_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Integrity violation in %: product_id % is a version of a product, not a product',
      TG_TABLE_NAME, NEW.product_id
      USING ERRCODE = 'check_violation', CONSTRAINT = TG_NAME;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER game_collections_product_not_version
  BEFORE INSERT OR UPDATE OF product_id ON game_collections
  FOR EACH ROW EXECUTE FUNCTION assert_entry_product_is_not_version();

CREATE TRIGGER list_entries_product_not_version
  BEFORE INSERT OR UPDATE OF product_id ON list_entries
  FOR EACH ROW EXECUTE FUNCTION assert_entry_product_is_not_version();

-- A copy's version is a version of its entry's product, as its release is one
-- of its entry's platform game (`collection_copies_release_match`). A copy on a
-- game's entry can name none, since that entry has no product to match.
CREATE FUNCTION assert_collection_copy_version_matches_entry()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.product_version_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM products AS v
    JOIN game_collections AS gc ON gc.product_id = v.parent_id
    WHERE v.id = NEW.product_version_id
      AND gc.id = NEW.entry_id
  ) THEN
    RAISE EXCEPTION
      'Integrity violation in %: product_version_id % is not a version of the product of entry %',
      TG_TABLE_NAME, NEW.product_version_id, NEW.entry_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'collection_copies_product_version_match';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER collection_copies_product_version_match
  BEFORE INSERT OR UPDATE OF product_version_id, entry_id ON collection_copies
  FOR EACH ROW EXECUTE FUNCTION assert_collection_copy_version_matches_entry();

-- The same rule on a list entry, which holds both ids itself. It also refuses a
-- version on an entry that names no product.
CREATE FUNCTION assert_list_entry_version_matches_product()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.product_version_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM products AS v
    WHERE v.id = NEW.product_version_id
      AND v.parent_id = NEW.product_id
  ) THEN
    RAISE EXCEPTION
      'Integrity violation in %: product_version_id % is not a version of product %',
      TG_TABLE_NAME, NEW.product_version_id, NEW.product_id
      USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'list_entries_product_version_match';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER list_entries_product_version_match
  BEFORE INSERT OR UPDATE OF product_version_id, product_id ON list_entries
  FOR EACH ROW EXECUTE FUNCTION assert_list_entry_version_matches_product();
