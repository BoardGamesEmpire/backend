-- CreateEnum
CREATE TYPE "PluginActivityCounter" AS ENUM ('OutboundCall', 'Emit', 'DriverCall', 'Refusal');

-- CreateEnum
CREATE TYPE "PluginActivityResolution" AS ENUM ('Minute', 'Hour', 'Day');

-- CreateTable
CREATE TABLE "plugin_activity_buckets" (
    "plugin_id" TEXT NOT NULL,
    "scope_type" "PluginGrantScope" NOT NULL,
    "scope_id" TEXT NOT NULL DEFAULT '',
    "household_id" TEXT,
    "user_id" TEXT,
    "counter" "PluginActivityCounter" NOT NULL,
    "label" TEXT NOT NULL,
    "resolution" "PluginActivityResolution" NOT NULL,
    "bucket_start" TIMESTAMPTZ(3) NOT NULL,
    "count" BIGINT NOT NULL DEFAULT 0,
    "errors" BIGINT NOT NULL DEFAULT 0,
    "duration_ms_sum" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "plugin_activity_buckets_pkey" PRIMARY KEY ("plugin_id","scope_type","scope_id","counter","label","resolution","bucket_start")
);

-- CreateIndex
CREATE INDEX "plugin_activity_buckets_resolution_bucket_start_idx" ON "plugin_activity_buckets"("resolution", "bucket_start");

-- CreateIndex
CREATE INDEX "plugin_activity_buckets_plugin_id_resolution_bucket_start_idx" ON "plugin_activity_buckets"("plugin_id", "resolution", "bucket_start");

-- CreateIndex
CREATE INDEX "plugin_activity_buckets_household_id_idx" ON "plugin_activity_buckets"("household_id");

-- CreateIndex
CREATE INDEX "plugin_activity_buckets_user_id_idx" ON "plugin_activity_buckets"("user_id");

-- AddForeignKey
ALTER TABLE "plugin_activity_buckets" ADD CONSTRAINT "plugin_activity_buckets_plugin_id_fkey" FOREIGN KEY ("plugin_id") REFERENCES "plugins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_activity_buckets" ADD CONSTRAINT "plugin_activity_buckets_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_activity_buckets" ADD CONSTRAINT "plugin_activity_buckets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- #67: keep a bucket's consent unit and its foreign key in step.
--
-- A bucket names its unit twice (why: the model's doc in
-- prisma/models/plugin/plugin-activity-bucket.prisma). These refuse a row
-- where the two disagree, from every writer: the recorder's store, a seed, a
-- script, or SQL.
--
-- The Household and User checks say IS NOT NULL out loud. A CHECK passes when
-- its expression is NULL, so "user_id" = "scope_id" alone would accept a User
-- row with no user_id, which nothing would then delete with the user.
--
-- Prisma cannot express CHECK constraints in the schema, so they are written
-- here by hand.

-- CheckConstraint
ALTER TABLE "plugin_activity_buckets"
  ADD CONSTRAINT "plugin_activity_buckets_server_scope"
  CHECK ("scope_type" <> 'Server' OR ("scope_id" = '' AND "household_id" IS NULL AND "user_id" IS NULL));

-- CheckConstraint
ALTER TABLE "plugin_activity_buckets"
  ADD CONSTRAINT "plugin_activity_buckets_household_scope"
  CHECK ("scope_type" <> 'Household' OR ("household_id" IS NOT NULL AND "household_id" = "scope_id" AND "user_id" IS NULL));

-- CheckConstraint
ALTER TABLE "plugin_activity_buckets"
  ADD CONSTRAINT "plugin_activity_buckets_user_scope"
  CHECK ("scope_type" <> 'User' OR ("user_id" IS NOT NULL AND "user_id" = "scope_id" AND "household_id" IS NULL));
