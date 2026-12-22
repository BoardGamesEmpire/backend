-- An import batch gets a row of its own (#122, #411). GET /games/import used to
-- page batches by their one job with no parent, which a batch of several
-- requested games breaks. Existing batches are filled in from their jobs: the
-- user and start time of the job with no parent, or of the oldest job left.
--
-- In one transaction, because Prisma does not make a migration file atomic: a
-- failure part way would leave jobs whose batch has no row.

BEGIN;

-- A server still running can start an import while this runs. A job added after
-- the backfill would have no batch row, so the foreign key below would fail and
-- the api would refuse to boot. With the lock, such an insert waits for COMMIT
-- and is then refused in place of the migration.
LOCK TABLE "jobs" IN SHARE ROW EXCLUSIVE MODE;

-- CreateTable
CREATE TABLE "import_batches" (
    "id" TEXT NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "client_request_id" TEXT,
    "user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id")
);

-- Backfill
INSERT INTO "import_batches" ("id", "correlation_id", "user_id", "created_at")
SELECT DISTINCT ON ("batch_id")
  "batch_id", COALESCE("payload"->>'correlationId', ''), "user_id", "created_at"
FROM "jobs"
WHERE "batch_id" IS NOT NULL
ORDER BY "batch_id", ("parent_job_id" IS NOT NULL), "created_at", "id";

-- CreateIndex
CREATE INDEX "import_batches_user_id_created_at_id_idx" ON "import_batches"("user_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "import_batch_user_client_request_id_unique" ON "import_batches"("user_id", "client_request_id");

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
