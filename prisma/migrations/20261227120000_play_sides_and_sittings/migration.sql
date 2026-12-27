-- #2007: a play's result belongs to its sides, a paused game is one play with
-- several sittings (`docs/adr/0011-results-belong-to-a-side.md`), and the
-- models take the glossary's names.
--
-- Hand-edited after generation, and one transaction, so a failure part way
-- leaves nothing behind. Nothing has ever read or written the play tables, so
-- they are dropped and created again instead of altered.
--
-- `GamePlaySession` and `SessionPlayer` are relabelled first, so a key scope or
-- a user permission that names one keeps its row. `GamePlayResult` goes with
-- its table, and a row that names it would stop the cast below. Only two tables
-- can hold one, and theirs are deleted: they grant nothing but the two
-- `create:play_record` permissions, which go too, and an API key left with no
-- key scopes can do nothing that needs a permission. The other three tables are
-- cast as they are. A webhook subscription's type must match one of its event
-- types, none of which is about a play's result, and media is contributed only
-- to a game or an event. If one of them does hold such a row, the cast fails
-- and names the value. A house rule's usage row, which nothing has written
-- either, stops the deploy the same way: its play is dropped below.
BEGIN;

DELETE FROM "api_key_scopes" WHERE "resource_type" = 'GamePlayResult';
DELETE FROM "user_permissions" WHERE "resource_type" = 'GamePlayResult';

ALTER TYPE "resource_types" RENAME VALUE 'GamePlaySession' TO 'Play';
ALTER TYPE "resource_types" RENAME VALUE 'SessionPlayer' TO 'PlayPlayer';

-- The permission rows are renamed in place too, as in
-- 20261015000200_data_gateway_rename, so they keep their ids and everything
-- that points at one carries over: a role's grant or its revocation, a user's
-- permission or denial, and an API key's scope. Left to the catalog sync, the
-- old slugs would be retired and new rows created with the shipped grants, so
-- access the Owner had taken away would come back. On a new database the table
-- is still empty here, and the catalog sync fills it after. The two
-- `create:play_record` rows are left for the sync to retire.
--
-- A plugin's consent decisions are not renamed. They name the slug its manifest
-- asks for, which no longer exists, so that grant confers nothing until the
-- plugin ships a manifest with the new one and it is consented to.
UPDATE "permissions"
SET "slug" = replace("slug", ':game_play_session', ':play'), "updated_at" = CURRENT_TIMESTAMP
WHERE "slug" IN (
  'read:game_play_session',
  'create:game_play_session', 'create:game_play_session:household',
  'update:game_play_session', 'update:game_play_session:household',
  'delete:game_play_session', 'delete:game_play_session:household', 'delete:game_play_session:moderate'
);

UPDATE "permissions"
SET "slug" = replace("slug", ':session_player', ':play_player'), "updated_at" = CURRENT_TIMESTAMP
WHERE "slug" IN ('create:session_player:join', 'create:session_player:observer:join');

UPDATE "permissions" SET "subject" = 'Play', "updated_at" = CURRENT_TIMESTAMP WHERE "subject" = 'GamePlaySession';
UPDATE "permissions" SET "subject" = 'PlayPlayer', "updated_at" = CURRENT_TIMESTAMP WHERE "subject" = 'SessionPlayer';

-- A play finds its event through its current sitting now. The catalog sync
-- brings its own rows up to date, but never a row the Owner changed, and a
-- condition on a column that is gone fails the check at the next start, which
-- retires the row. So the shipped condition is moved here. One the Owner wrote
-- is left as it is: if it names a dropped column, that check retires the row
-- and says why.
UPDATE "permissions"
SET "conditions" = '{"currentSitting": {"is": {"occurrence": {"is": {"eventId": "{{ eventId }}"}}}}}', "updated_at" = CURRENT_TIMESTAMP
WHERE "subject" = 'Play'
  AND "conditions" = '{"occurrence": {"is": {"eventId": "{{ eventId }}"}}}';

UPDATE "permissions"
SET "conditions" = '{"play": {"is": {"currentSitting": {"is": {"occurrence": {"is": {"eventId": "{{ eventId }}"}}}}}}}', "updated_at" = CURRENT_TIMESTAMP
WHERE "subject" = 'PlayPlayer'
  AND "conditions" = '{"gamePlaySession": {"is": {"occurrence": {"is": {"eventId": "{{ eventId }}"}}}}}';

-- AlterEnum
CREATE TYPE "resource_types_new" AS ENUM ('SystemSetting', 'AuditLog', 'ServerLog', 'Notification', 'SafeHttpPolicy', 'PrivacyPolicy', 'DefaultHomeLayout', 'Media', 'MediaObject', 'MediaContribution', 'WebhookSubscription', 'Quota', 'Job', 'Plugin', 'PluginGrant', 'HouseholdPlugin', 'UserPlugin', 'PluginLifecycleEvent', 'PluginRegistrySource', 'User', 'UserProfile', 'UserHomeLayout', 'UserPreferences', 'UserGameCustomization', 'Friendship', 'UpstreamAccount', 'FeedbackReport', 'FeedbackSinkDispatch', 'Campaign', 'Game', 'GameCollection', 'GameCreationRequest', 'GameCustomization', 'DataGateway', 'DataGatewaySearch', 'GameShare', 'List', 'Platform', 'PlatformGame', 'Play', 'PlayPlayer', 'RuleVariant', 'Store', 'Household', 'HouseholdMember', 'HouseholdRole', 'HouseholdBan', 'Invite', 'Event', 'EventAttendee', 'EventAttendeeGameList', 'EventAvailabilityVote', 'EventChatMessage', 'EventCheckIn', 'EventGame', 'EventGameNomination', 'EventGameVote', 'EventOccurrence', 'EventPolicy', 'Permission', 'Role', 'RolePermission');
ALTER TABLE "api_key_scopes" ALTER COLUMN "resource_type" TYPE "resource_types_new" USING ("resource_type"::text::"resource_types_new");
ALTER TABLE "media_contributions" ALTER COLUMN "subject_type" TYPE "resource_types_new" USING ("subject_type"::text::"resource_types_new");
ALTER TABLE "media_uploads" ALTER COLUMN "contribute_subject_type" TYPE "resource_types_new" USING ("contribute_subject_type"::text::"resource_types_new");
ALTER TABLE "webhook_subscriptions" ALTER COLUMN "resource_type" TYPE "resource_types_new" USING ("resource_type"::text::"resource_types_new");
ALTER TABLE "user_permissions" ALTER COLUMN "resource_type" TYPE "resource_types_new" USING ("resource_type"::text::"resource_types_new");
ALTER TYPE "resource_types" RENAME TO "resource_types_old";
ALTER TYPE "resource_types_new" RENAME TO "resource_types";
DROP TYPE "public"."resource_types_old";

-- DropTable
ALTER TABLE "rule_variant_usages" DROP CONSTRAINT "rule_variant_usages_session_id_fkey";
DROP TABLE "game_play_results";
DROP TABLE "session_players";
DROP TABLE "game_play_session_expansions";
DROP TABLE "game_play_sessions";

-- DropEnum
DROP TYPE "game_play_contexts";
DROP TYPE "game_play_session_statuses";
DROP TYPE "result_types";

-- RenameColumn, with its indexes
ALTER TABLE "rule_variant_usages" RENAME COLUMN "session_id" TO "play_id";
ALTER INDEX "rule_variant_usages_session_id_idx" RENAME TO "rule_variant_usages_play_id_idx";
ALTER INDEX "rule_variant_usages_rule_variant_id_session_id_key" RENAME TO "rule_variant_usages_rule_variant_id_play_id_key";

-- CreateEnum
CREATE TYPE "play_contexts" AS ENUM ('Campaign', 'Casual', 'Competitive', 'Convention', 'Demo', 'League', 'OneShot', 'OrganizedEvent', 'Tournament', 'Virtual');

-- CreateEnum
CREATE TYPE "play_roles" AS ENUM ('Player', 'GameMaster', 'Spectator');

-- CreateEnum
CREATE TYPE "play_outcomes" AS ENUM ('Won', 'Lost', 'Drew');

-- CreateEnum
CREATE TYPE "play_statuses" AS ENUM ('InProgress', 'Paused', 'Completed', 'Abandoned');

-- CreateTable
CREATE TABLE "play_expansions" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "platform_game_id" TEXT NOT NULL,

    CONSTRAINT "play_expansions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_players" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "user_id" TEXT,
    "guest_name" TEXT,
    "role" "play_roles" NOT NULL DEFAULT 'Player',
    "side_id" TEXT,
    "outcome" "play_outcomes",
    "eliminated" BOOLEAN NOT NULL DEFAULT false,
    "player_position" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_players_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_presence" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "sitting_id" TEXT NOT NULL,
    "player_id" TEXT NOT NULL,
    "joined_at" TIMESTAMPTZ(3),
    "left_at" TIMESTAMPTZ(3),

    CONSTRAINT "play_presence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_sides" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "name" TEXT,
    "score" DOUBLE PRECISION,
    "placement" INTEGER,
    "outcome" "play_outcomes",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_sides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "play_sittings" (
    "id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "occurrence_id" TEXT,
    "date" DATE NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "venue" TEXT,
    "duration_minutes" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "play_sittings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plays" (
    "id" TEXT NOT NULL,
    "platform_game_id" TEXT NOT NULL,
    "release_id" TEXT,
    "household_id" TEXT,
    "recorded_by_id" TEXT,
    "session_number" INTEGER,
    "chapter" TEXT,
    "milestone" TEXT,
    "context" "play_contexts" NOT NULL DEFAULT 'Casual',
    "status" "play_statuses" NOT NULL DEFAULT 'InProgress',
    "turns" INTEGER,
    "current_sitting_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plays_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "play_expansions_play_id_platform_game_id_key" ON "play_expansions"("play_id", "platform_game_id");

-- CreateIndex
CREATE INDEX "play_players_user_id_idx" ON "play_players"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_players_play_id_id_key" ON "play_players"("play_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "play_players_play_id_user_id_key" ON "play_players"("play_id", "user_id");

-- CreateIndex
CREATE INDEX "play_presence_player_id_idx" ON "play_presence"("player_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_presence_sitting_id_player_id_key" ON "play_presence"("sitting_id", "player_id");

-- CreateIndex
CREATE UNIQUE INDEX "play_sides_play_id_id_key" ON "play_sides"("play_id", "id");

-- CreateIndex
CREATE INDEX "play_sittings_occurrence_id_idx" ON "play_sittings"("occurrence_id");

-- CreateIndex
CREATE INDEX "play_sittings_date_idx" ON "play_sittings"("date");

-- CreateIndex
CREATE UNIQUE INDEX "play_sittings_play_id_id_key" ON "play_sittings"("play_id", "id");

-- CreateIndex
CREATE INDEX "plays_platform_game_id_idx" ON "plays"("platform_game_id");

-- CreateIndex
CREATE INDEX "plays_release_id_idx" ON "plays"("release_id");

-- CreateIndex
CREATE INDEX "plays_household_id_idx" ON "plays"("household_id");

-- CreateIndex
CREATE INDEX "plays_recorded_by_id_idx" ON "plays"("recorded_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "plays_id_current_sitting_id_key" ON "plays"("id", "current_sitting_id");

-- AddForeignKey
ALTER TABLE "play_expansions" ADD CONSTRAINT "play_expansions_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_expansions" ADD CONSTRAINT "play_expansions_platform_game_id_fkey" FOREIGN KEY ("platform_game_id") REFERENCES "platform_games"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_players" ADD CONSTRAINT "play_players_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_players" ADD CONSTRAINT "play_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_players" ADD CONSTRAINT "play_players_play_id_side_id_fkey" FOREIGN KEY ("play_id", "side_id") REFERENCES "play_sides"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "play_presence" ADD CONSTRAINT "play_presence_play_id_sitting_id_fkey" FOREIGN KEY ("play_id", "sitting_id") REFERENCES "play_sittings"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_presence" ADD CONSTRAINT "play_presence_play_id_player_id_fkey" FOREIGN KEY ("play_id", "player_id") REFERENCES "play_players"("play_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_sides" ADD CONSTRAINT "play_sides_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_sittings" ADD CONSTRAINT "play_sittings_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "play_sittings" ADD CONSTRAINT "play_sittings_occurrence_id_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "event_occurrences"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plays" ADD CONSTRAINT "plays_platform_game_id_fkey" FOREIGN KEY ("platform_game_id") REFERENCES "platform_games"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plays" ADD CONSTRAINT "plays_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "game_releases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plays" ADD CONSTRAINT "plays_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plays" ADD CONSTRAINT "plays_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plays" ADD CONSTRAINT "plays_id_current_sitting_id_fkey" FOREIGN KEY ("id", "current_sitting_id") REFERENCES "play_sittings"("play_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "rule_variant_usages" ADD CONSTRAINT "rule_variant_usages_play_id_fkey" FOREIGN KEY ("play_id") REFERENCES "plays"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Someone who played is on a side, and a game master or a spectator is on none.
ALTER TABLE "play_players" ADD CONSTRAINT "play_players_side_when_playing"
  CHECK (("role" = 'Player') = ("side_id" IS NOT NULL));

-- Only someone who played has an outcome or can be eliminated.
ALTER TABLE "play_players" ADD CONSTRAINT "play_players_result_when_playing"
  CHECK ("role" = 'Player' OR ("outcome" IS NULL AND NOT "eliminated"));

ALTER TABLE "play_sides" ADD CONSTRAINT "play_sides_placement_positive" CHECK ("placement" >= 1);

ALTER TABLE "play_sittings" ADD CONSTRAINT "play_sittings_duration_not_negative" CHECK ("duration_minutes" >= 0);

ALTER TABLE "play_presence" ADD CONSTRAINT "play_presence_left_after_joined" CHECK ("left_at" >= "joined_at");

-- The old table's trigger went with it: a play's release is one of its platform
-- game's (20260506055915_add_release_fks_and_integrity).
CREATE TRIGGER plays_release_match
  BEFORE INSERT OR UPDATE OF release_id, platform_game_id ON plays
  FOR EACH ROW EXECUTE FUNCTION assert_release_matches_platform_game();

COMMIT;
