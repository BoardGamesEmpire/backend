-- When an import request's games were queued, so a repeat of the request can
-- queue a batch that was written and never was (#900). Null for the batches
-- that exist: none of them holds a client request id, so no request repeats one.

-- AlterTable
ALTER TABLE "import_batches" ADD COLUMN "queued_at" TIMESTAMPTZ(3);
