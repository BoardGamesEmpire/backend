-- #933: the stores digital copies of games are bought from. The enum needs the
-- new value because a direct user permission or an API key scope names the
-- resource type. Names are unique ignoring case, through an index on
-- lower("name") that the Prisma schema can't express.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE 'Store';

-- CreateTable
CREATE TABLE "stores" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "site_url" TEXT,
    "key" TEXT,
    "retired_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stores_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stores_key_key" ON "stores"("key");

-- CreateIndex
CREATE UNIQUE INDEX "stores_name_lower_key" ON "stores"(lower("name"));
