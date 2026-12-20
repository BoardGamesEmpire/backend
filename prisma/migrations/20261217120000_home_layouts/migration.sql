-- #1830: home layouts. A user's own home layout, one row per user who chose
-- one, and the server's default home layout, at most one row. The enum needs
-- the new values because a direct user permission or an API key scope names
-- the resource type.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE 'DefaultHomeLayout';
ALTER TYPE "resource_types" ADD VALUE 'UserHomeLayout';

-- One sequence numbers the versions of every home layout, a user's own and
-- the default, so a version is never reused, not even after a layout is
-- removed and saved again. A device holding a version from before the removal
-- then gets a conflict, never a match.
CREATE SEQUENCE "home_layout_versions" AS INTEGER;

-- CreateTable
CREATE TABLE "user_home_layouts" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "entries" JSONB NOT NULL,
    "version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_home_layouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "default_home_layouts" (
    "id" TEXT NOT NULL,
    "singleton" BOOLEAN NOT NULL DEFAULT true,
    "entries" JSONB NOT NULL,
    "version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "default_home_layouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_home_layouts_user_id_key" ON "user_home_layouts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "default_home_layouts_singleton_key" ON "default_home_layouts"("singleton");

-- AddForeignKey
ALTER TABLE "user_home_layouts" ADD CONSTRAINT "user_home_layouts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
