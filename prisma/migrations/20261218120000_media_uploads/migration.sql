-- #62, #1251: uploads in progress, and the settings that limit them.
--
-- An upload is staged to disk before it becomes media, and its row records the
-- staged file, who is uploading it and what it will become. The row is deleted
-- in the transaction that creates the media object, and an expired row is
-- removed with its staged file by the worker's upload sweep.
--
-- The three settings are held to their ranges by CHECK constraints, which
-- Prisma cannot express in the schema (see
-- prisma/models/system/system-setting.prisma). The ranges must match
-- MAX_UPLOAD_MEBIBYTES, MAX_OPEN_UPLOADS_PER_USER and UPLOAD_IDLE_EXPIRY_HOURS
-- in libs/api/system-settings/src/lib/dto/update-system-settings.dto.ts.

-- CreateEnum
CREATE TYPE "media_upload_protocols" AS ENUM ('Multipart');

-- AlterTable
ALTER TABLE "system_settings" ADD COLUMN     "max_open_uploads_per_user" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "max_upload_mebibytes" INTEGER NOT NULL DEFAULT 1024,
ADD COLUMN     "upload_idle_expiry_hours" INTEGER NOT NULL DEFAULT 24;

-- CreateTable
CREATE TABLE "media_uploads" (
    "id" TEXT NOT NULL,
    "uploader_id" TEXT NOT NULL,
    "protocol" "media_upload_protocols" NOT NULL,
    "declared_bytes" BIGINT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "original_name" TEXT,
    "contribute_subject_type" "resource_types",
    "contribute_subject_id" TEXT,
    "contribute_category" TEXT,
    "target_driver_slug" TEXT,
    "target_driver_key" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "media_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "media_uploads_uploader_id_expires_at_idx" ON "media_uploads"("uploader_id", "expires_at");

-- CreateIndex
CREATE INDEX "media_uploads_expires_at_idx" ON "media_uploads"("expires_at");

-- AddForeignKey
ALTER TABLE "media_uploads" ADD CONSTRAINT "media_uploads_uploader_id_fkey" FOREIGN KEY ("uploader_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_max_upload_mebibytes_range"
  CHECK ("max_upload_mebibytes" BETWEEN 1 AND 1048576);

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_max_open_uploads_per_user_range"
  CHECK ("max_open_uploads_per_user" BETWEEN 1 AND 100);

-- CheckConstraint
ALTER TABLE "system_settings"
  ADD CONSTRAINT "system_settings_upload_idle_expiry_hours_range"
  CHECK ("upload_idle_expiry_hours" BETWEEN 1 AND 720);
