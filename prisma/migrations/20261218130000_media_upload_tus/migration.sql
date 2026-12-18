-- #62: resumable uploads over tus.
--
-- A tus upload arrives in as many requests as the client needs, so tus keeps
-- its own record of it (size, offset, metadata) between them. That record is
-- kept on the upload's row rather than in a file beside the staged bytes, so
-- the row stays the one account of an upload in progress and the worker's
-- upload sweep removes both together.

-- AlterEnum
ALTER TYPE "media_upload_protocols" ADD VALUE 'Tus';

-- AlterTable
ALTER TABLE "media_uploads" ADD COLUMN     "tus_upload" JSONB;
