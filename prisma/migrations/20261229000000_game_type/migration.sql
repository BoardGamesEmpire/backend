-- #1568: what kind of game a game is, and which kinds a DataGateway covers.
-- #1569: virtual tabletop platforms. #1570: the game type search filter axis.
-- No backfill: nothing is deployed, so a game gets its type when imported.

-- CreateEnum
CREATE TYPE "game_types" AS ENUM ('BoardGame', 'VideoGame', 'TabletopRolePlayingGame', 'TradingCardGame', 'TraditionalCardGame');

-- AlterEnum: each value goes where the schema lists it, so ordering follows it.
ALTER TYPE "platform_types" ADD VALUE 'VirtualTabletop' AFTER 'Arcade';
ALTER TYPE "search_filter_axes" ADD VALUE 'GameType' AFTER 'PlayTime';

-- AlterTable
ALTER TABLE "games" ADD COLUMN "game_type" "game_types";

-- AlterTable
ALTER TABLE "data_gateways" ADD COLUMN "coverage_game_types" "game_types"[] DEFAULT ARRAY[]::"game_types"[];
