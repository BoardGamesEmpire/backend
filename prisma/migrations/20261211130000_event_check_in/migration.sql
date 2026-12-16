-- #1748: a check-in to a date. Deleted with its date or attendee; the user column empties if the account is deleted. Undoing deletes the row; the audit log keeps it.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE 'EventCheckIn';

-- CreateTable
CREATE TABLE "event_check_ins" (
    "id" TEXT NOT NULL,
    "occurrence_id" TEXT NOT NULL,
    "attendee_id" TEXT NOT NULL,
    "checked_in_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checked_in_by_id" TEXT,

    CONSTRAINT "event_check_ins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "event_check_ins_attendee_id_idx" ON "event_check_ins"("attendee_id");

-- CreateIndex
CREATE UNIQUE INDEX "event_check_ins_occurrence_id_attendee_id_key" ON "event_check_ins"("occurrence_id", "attendee_id");

-- AddForeignKey
ALTER TABLE "event_check_ins" ADD CONSTRAINT "event_check_ins_occurrence_id_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "event_occurrences"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_check_ins" ADD CONSTRAINT "event_check_ins_attendee_id_fkey" FOREIGN KEY ("attendee_id") REFERENCES "event_attendees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_check_ins" ADD CONSTRAINT "event_check_ins_checked_in_by_id_fkey" FOREIGN KEY ("checked_in_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
