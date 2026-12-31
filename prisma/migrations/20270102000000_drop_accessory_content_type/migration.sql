-- An accessory is a product, not a game, so the content type `Accessory` goes
-- (#1580). Postgres can't drop a value from an enum, so the type is made again
-- without it. An accessory game becomes `Unknown` and loses its add-on links.
--
-- In one transaction, because Prisma does not make a migration file atomic.

BEGIN;

-- First, while the rows still say which games are accessories.
DELETE FROM "game_expansions" AS ge
  USING "games" AS g
  WHERE g."id" = ge."expansion_game_id" AND g."content_type" = 'Accessory';

UPDATE "games" SET "content_type" = 'Unknown' WHERE "content_type" = 'Accessory';
UPDATE "platform_games" SET "content_type" = 'Unknown' WHERE "content_type" = 'Accessory';
UPDATE "data_gateways"
  SET "coverage_content_types" = array_remove("coverage_content_types", 'Accessory')
  WHERE 'Accessory' = ANY ("coverage_content_types");

ALTER TABLE "games" ALTER COLUMN "content_type" DROP DEFAULT;
ALTER TABLE "data_gateways" ALTER COLUMN "coverage_content_types" DROP DEFAULT;

ALTER TYPE "content_types" RENAME TO "content_types_old";
CREATE TYPE "content_types" AS ENUM (
  'BaseGame',
  'Bundle',
  'DLC',
  'Expansion',
  'Remake',
  'Remaster',
  'StandaloneExpansion',
  'Unknown',
  'ExpandedEdition',
  'Mod',
  'Port'
);

ALTER TABLE "games"
  ALTER COLUMN "content_type" TYPE "content_types" USING ("content_type"::text::"content_types");
ALTER TABLE "platform_games"
  ALTER COLUMN "content_type" TYPE "content_types" USING ("content_type"::text::"content_types");
ALTER TABLE "data_gateways"
  ALTER COLUMN "coverage_content_types" TYPE "content_types"[]
  USING ("coverage_content_types"::text[]::"content_types"[]);

ALTER TABLE "games" ALTER COLUMN "content_type" SET DEFAULT 'BaseGame';
ALTER TABLE "data_gateways" ALTER COLUMN "coverage_content_types" SET DEFAULT ARRAY[]::"content_types"[];

DROP TYPE "content_types_old";

COMMIT;
