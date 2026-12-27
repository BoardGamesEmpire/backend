import { ContentType, GameType, PlatformType } from '@bge/database';
import * as proto from '@boardgamesempire/proto-gateway';
import type { GameSearchFilter } from './search-filter';
import {
  gameRangeConditions,
  localFilterConditions,
  resolveGameTypeFilter,
  toProtoSearchFilter,
} from './search-filter';

/** The builders on a search that leaves no game type out, so the other axes show alone. */
const toProto = (filter: GameSearchFilter) => toProtoSearchFilter({ excludedGameTypes: [], ...filter });
const local = (filter: GameSearchFilter) => localFilterConditions({ excludedGameTypes: [], ...filter });

describe('the publish-year filter on the api (#719)', () => {
  describe('toProtoSearchFilter', () => {
    it('sends the bounds given, and include unknown only when set', () => {
      expect(toProto({ publishYearMin: 1990, publishYearMax: null, publishYearIncludeUnknown: true })).toEqual({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        publishYear: { min: 1990, includeUnknown: true },
      });
      expect(toProto({ publishYearMax: -500, publishYearIncludeUnknown: false })).toEqual({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        publishYear: { max: -500 },
      });
    });

    it('sends year 0 as a bound', () => {
      expect(toProto({ publishYearMin: 0 })?.publishYear).toEqual({ min: 0 });
    });

    it('sends nothing when only include unknown is set, since it alone narrows nothing', () => {
      expect(toProto({ publishYearIncludeUnknown: true })).toBeUndefined();
      expect(toProto({ publishYearMin: null, publishYearMax: null })).toBeUndefined();
    });
  });

  describe('localFilterConditions', () => {
    it('narrows the search in the game catalog to the range, both bounds inclusive', () => {
      expect(local({ publishYearMin: 1990, publishYearMax: 2000 })).toEqual([
        { publishYear: { gte: 1990, lte: 2000 } },
      ]);
      expect(local({ publishYearMax: 0 })).toEqual([{ publishYear: { lte: 0 } }]);
    });

    it('keeps games with no publish year when the range includes unknown ones', () => {
      expect(local({ publishYearMin: 1990, publishYearMax: 2000, publishYearIncludeUnknown: true })).toEqual([
        { OR: [{ publishYear: { gte: 1990, lte: 2000 } }, { publishYear: null }] },
      ]);
    });

    it('adds no condition when the range has no bound', () => {
      expect(local({ publishYearIncludeUnknown: true, publishYearMin: null })).toEqual([]);
    });
  });
});

describe('the player-count and play-time filters on the api (#869)', () => {
  /** A game whose play time `fitsUpTo` keeps: its own time, or its only one, within the bound. */
  const fitsUpTo = (max: number) => ({
    OR: [{ maxPlayTime: { lte: max } }, { maxPlayTime: null, minPlayTime: { lte: max } }],
  });

  /** A game whose play time `fitsFrom` keeps: its own time, or its only one, from the bound. */
  const fitsFrom = (min: number) => ({
    OR: [{ minPlayTime: { gte: min } }, { minPlayTime: null, maxPlayTime: { gte: min } }],
  });

  describe('toProtoSearchFilter', () => {
    it('sends a player-count range, and no play time when none is given', () => {
      const filter = toProto({ playerCountMin: 3, playerCountMax: 5 });

      expect(filter).toEqual({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        playerCount: { min: 3, max: 5 },
      });
      expect(filter).not.toHaveProperty('playTime');
    });

    // The coordinator reads a single player-count bound as one count, so
    // the api sends it as given rather than as a range of its own.
    it('sends a single player-count bound as given', () => {
      expect(toProto({ playerCountMin: 5 })?.playerCount).toEqual({ min: 5 });
    });

    it('sends a play-time range in minutes, 0 included, and include unknown only when set', () => {
      expect(toProto({ playTimeMin: 0, playTimeMax: 90, playTimeIncludeUnknown: true })?.playTime).toEqual({
        min: 0,
        max: 90,
        includeUnknown: true,
      });
      expect(toProto({ playTimeMax: 90, playTimeIncludeUnknown: false })?.playTime).toEqual({ max: 90 });
    });

    it('sends nothing when only include unknown is set, since it alone narrows nothing', () => {
      expect(toProto({ playTimeIncludeUnknown: true })).toBeUndefined();
      expect(toProto({ playerCountIncludeUnknown: true, playerCountMin: null })).toBeUndefined();
    });
  });

  describe('localFilterConditions', () => {
    // A single bound is one count: a 2–4 game fails `maxPlayers >= 5`, a 2–6
    // game passes both. A null count fails either comparison, so a game
    // missing one is never matched as known.
    it('reads playerCountMin=5 alone as games that support 5 players', () => {
      expect(local({ playerCountMin: 5 })).toEqual([{ minPlayers: { lte: 5 }, maxPlayers: { gte: 5 } }]);
    });

    it('keeps only games that support every player count in the range', () => {
      expect(local({ playerCountMin: 3, playerCountMax: 5 })).toEqual([
        { minPlayers: { lte: 3 }, maxPlayers: { gte: 5 } },
      ]);
    });

    it('keeps games missing either player count when the range includes unknown ones', () => {
      expect(local({ playerCountMax: 4, playerCountIncludeUnknown: true })).toEqual([
        {
          OR: [
            { minPlayers: { lte: 4 }, maxPlayers: { gte: 4 } },
            { OR: [{ minPlayers: null }, { maxPlayers: null }] },
          ],
        },
      ]);
    });

    // A game with only a minimum of 60 is a 60-minute game: the second arm
    // keeps it under playTimeMax=90 and drops it under playTimeMax=45.
    it('reads a game with one play time as that time, and keeps games with none when unknown ones are included', () => {
      expect(local({ playTimeMax: 90, playTimeIncludeUnknown: true })).toEqual([
        { OR: [fitsUpTo(90), { minPlayTime: null, maxPlayTime: null }] },
      ]);
    });

    it('narrows only the side a play-time bound is given for', () => {
      expect(local({ playTimeMin: 45 })).toEqual([fitsFrom(45)]);
      expect(local({ playTimeMax: 90 })).toEqual([fitsUpTo(90)]);
    });

    it('keeps only games whose whole play time fits a range with both bounds', () => {
      expect(local({ playTimeMin: 30, playTimeMax: 90 })).toEqual([{ AND: [fitsFrom(30), fitsUpTo(90)] }]);
    });

    it('adds one condition for each filter given', () => {
      expect(local({ publishYearMin: 1990, playerCountMin: 2, playTimeMax: 60 })).toEqual([
        { publishYear: { gte: 1990 } },
        { minPlayers: { lte: 2 }, maxPlayers: { gte: 2 } },
        fitsUpTo(60),
      ]);
    });

    it('adds no condition when a range has no bound', () => {
      expect(local({ playerCountIncludeUnknown: true, playTimeIncludeUnknown: true, playTimeMin: null })).toEqual([]);
    });
  });
});

describe('gameRangeConditions (#1187)', () => {
  it('narrows nothing without a bound', () => {
    expect(gameRangeConditions({})).toEqual([]);
    expect(gameRangeConditions({ playTimeIncludeUnknown: true })).toEqual([]);
  });

  it('is the range half of localFilterConditions', () => {
    // The offered-games read nests these under an entry's game, so they must be
    // exactly the conditions the search applies, after its two list filters.
    const filter = {
      excludedGameTypes: [],
      contentTypes: [ContentType.BaseGame],
      platformTypes: [PlatformType.Tabletop],
      publishYearMin: 2000,
      playerCountMin: 4,
      playTimeMax: 60,
      playTimeIncludeUnknown: true,
    };

    const ranges = gameRangeConditions(filter);

    expect(ranges).toHaveLength(3);
    expect(localFilterConditions(filter).slice(2)).toEqual(ranges);
  });
});

describe('the game type filter on the api (#1570)', () => {
  const { BoardGame, TabletopRolePlayingGame, TradingCardGame } = GameType;
  const DEFAULT = [TabletopRolePlayingGame, TradingCardGame];
  const lists = (gameTypes: GameType[], excludedGameTypes: GameType[]) => ({ gameTypes, excludedGameTypes });

  it.each([
    ['names neither list', {}, lists([], DEFAULT)],
    ['sends both as null', { gameTypes: null, excludedGameTypes: null }, lists([], DEFAULT)],
    ['leaves nothing out', { excludedGameTypes: [] }, lists([], [])],
    ['sends an empty list of types to find', { gameTypes: [] }, lists([], [])],
    ['names types to find', { gameTypes: [TradingCardGame] }, lists([TradingCardGame], [])],
    [
      'names both, with repeats',
      { gameTypes: [BoardGame, BoardGame], excludedGameTypes: [BoardGame, BoardGame] },
      lists([BoardGame], [BoardGame]),
    ],
  ])('resolves a search that %s', (_label, filter, resolved) => {
    expect(resolveGameTypeFilter(filter)).toEqual(resolved);
  });

  it('sends the default with a search that names no game type', () => {
    expect(toProtoSearchFilter({})?.excludedGameTypes).toEqual([
      proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      proto.GameType.GAME_TYPE_TRADING_CARD_GAME,
    ]);
    expect(toProtoSearchFilter({ excludedGameTypes: [] })).toBeUndefined();
  });

  it('applies both lists to the game catalog when both are named', () => {
    expect(localFilterConditions({ gameTypes: [BoardGame], excludedGameTypes: [TradingCardGame] })).toEqual([
      { gameType: { in: [BoardGame] } },
      { OR: [{ gameType: null }, { gameType: { notIn: [TradingCardGame] } }] },
    ]);
  });

  it('keeps games with no game type when types are only left out', () => {
    expect(localFilterConditions({})).toEqual([{ OR: [{ gameType: null }, { gameType: { notIn: DEFAULT } }] }]);
    expect(localFilterConditions({ gameTypes: [BoardGame] })).toEqual([{ gameType: { in: [BoardGame] } }]);
  });
});
