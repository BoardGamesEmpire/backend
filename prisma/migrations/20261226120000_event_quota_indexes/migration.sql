-- The event quota counts the events a user or a household created since a time
-- (#1932). Each index on the id alone gains created_at after it, so it still
-- serves every lookup by that id.
BEGIN;

DROP INDEX "events_household_id_idx";
DROP INDEX "events_created_by_id_idx";

CREATE INDEX "events_household_id_created_at_idx" ON "events"("household_id", "created_at");
CREATE INDEX "events_created_by_id_created_at_idx" ON "events"("created_by_id", "created_at");

COMMIT;
