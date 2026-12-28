-- #1571: products, their versions, their links to games and their DataGateway sources.

-- CreateEnum
CREATE TYPE "product_game_roles" AS ENUM ('Plays', 'Adds', 'Supports', 'Component');

-- CreateEnum
CREATE TYPE "product_kinds" AS ENUM ('Book', 'Accessory', 'Sealed', 'CardPrinting', 'Deck', 'Other');

-- AlterEnum: the value goes where the schema lists it, so ordering follows it.
ALTER TYPE "resource_types" ADD VALUE 'Product' AFTER 'PlayPlayer';

-- CreateTable
CREATE TABLE "product_publishers" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "publisher_id" TEXT NOT NULL,
    "role" "publisher_roles" NOT NULL DEFAULT 'Primary',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_publishers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_designers" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "designer_id" TEXT NOT NULL,
    "role" "designer_roles" NOT NULL DEFAULT 'Primary',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_designers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_artists" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "artist_id" TEXT NOT NULL,
    "role" "artist_roles" NOT NULL DEFAULT 'Primary',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_artists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_games" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "game_id" TEXT NOT NULL,
    "role" "product_game_roles" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_games_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_languages" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "language_tag_id" TEXT NOT NULL,

    CONSTRAINT "product_languages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_sources" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "gateway_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "source_url" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "description" TEXT,
    "image" TEXT,
    "thumbnail" TEXT,
    "publish_year" INTEGER,
    "kind" "product_kinds" NOT NULL,
    "game_type" "game_types",
    "platform_id" TEXT,
    "parent_id" TEXT,
    "format" TEXT,
    "isbn13" TEXT,
    "isbn10" TEXT,
    "page_count" INTEGER,
    "product_code" TEXT,
    "average_rating" DOUBLE PRECISION,
    "bayes_rating" DOUBLE PRECISION,
    "ratings_count" INTEGER,
    "reach" "reach_types" NOT NULL DEFAULT 'Private',
    "created_by_id" TEXT,
    "updated_by_id" TEXT,
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_publishers_product_id_publisher_id_key" ON "product_publishers"("product_id", "publisher_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_designers_product_id_designer_id_key" ON "product_designers"("product_id", "designer_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_artists_product_id_artist_id_key" ON "product_artists"("product_id", "artist_id");

-- CreateIndex
CREATE INDEX "product_games_game_id_idx" ON "product_games"("game_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_games_product_id_game_id_key" ON "product_games"("product_id", "game_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_languages_product_id_language_tag_id_key" ON "product_languages"("product_id", "language_tag_id");

-- CreateIndex
CREATE INDEX "product_sources_product_id_idx" ON "product_sources"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_sources_gateway_id_external_id_key" ON "product_sources"("gateway_id", "external_id");

-- CreateIndex
CREATE INDEX "products_parent_id_idx" ON "products"("parent_id");

-- CreateIndex
CREATE INDEX "products_platform_id_idx" ON "products"("platform_id");

-- CreateIndex
CREATE INDEX "products_created_by_id_idx" ON "products"("created_by_id");

-- AddForeignKey
ALTER TABLE "product_publishers" ADD CONSTRAINT "product_publishers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_publishers" ADD CONSTRAINT "product_publishers_publisher_id_fkey" FOREIGN KEY ("publisher_id") REFERENCES "publishers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_designers" ADD CONSTRAINT "product_designers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_designers" ADD CONSTRAINT "product_designers_designer_id_fkey" FOREIGN KEY ("designer_id") REFERENCES "designers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_artists" ADD CONSTRAINT "product_artists_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_artists" ADD CONSTRAINT "product_artists_artist_id_fkey" FOREIGN KEY ("artist_id") REFERENCES "artists"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_games" ADD CONSTRAINT "product_games_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_games" ADD CONSTRAINT "product_games_game_id_fkey" FOREIGN KEY ("game_id") REFERENCES "games"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_languages" ADD CONSTRAINT "product_languages_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_languages" ADD CONSTRAINT "product_languages_language_tag_id_fkey" FOREIGN KEY ("language_tag_id") REFERENCES "language_tags"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_sources" ADD CONSTRAINT "product_sources_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_sources" ADD CONSTRAINT "product_sources_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "data_gateways"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_platform_id_fkey" FOREIGN KEY ("platform_id") REFERENCES "platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Prisma can't express CHECK constraints (#1571).
ALTER TABLE "products" ADD CONSTRAINT "products_not_own_parent" CHECK ("parent_id" IS NULL OR "parent_id" <> "id");
ALTER TABLE "products" ADD CONSTRAINT "products_version_facts_on_versions" CHECK (
  "parent_id" IS NOT NULL OR num_nonnulls("format", "isbn13", "isbn10", "page_count", "product_code") = 0);
ALTER TABLE "products" ADD CONSTRAINT "products_version_reads_parent" CHECK (
  "parent_id" IS NULL OR num_nonnulls("platform_id", "game_type") = 0);
