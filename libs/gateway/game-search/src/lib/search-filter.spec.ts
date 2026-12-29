import { SearchFilterAxis } from '@bge/database';
import * as proto from '@boardgamesempire/proto-gateway';
import {
  filterFor,
  matchesFilter,
  matchesProductFilter,
  productFilterOf,
  toResultFilter,
  unfilterableAxes,
} from './search-filter';

const game = (yearPublished?: number): proto.GameSearchData => ({
  externalId: 'g',
  title: 'G',
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  yearPublished,
  availablePlatforms: [],
  availableReleases: [],
  baseGameExternalIds: [],
  crossReferences: [],
});

const range = (publishYear: proto.IntRange) =>
  toResultFilter({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], publishYear });

/** A game for `minPlayers` to `maxPlayers` players, either of which may be missing. */
const forPlayers = (minPlayers?: number, maxPlayers?: number): proto.GameSearchData => ({
  ...game(),
  minPlayers,
  maxPlayers,
});

/** A game that plays in `minPlaytime` to `maxPlaytime` minutes, either of which may be missing. */
const playing = (minPlaytime?: number, maxPlaytime?: number): proto.GameSearchData => ({
  ...game(),
  minPlaytime,
  maxPlaytime,
});

const players = (playerCount: proto.IntRange) =>
  toResultFilter({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], playerCount });

const minutes = (playTime: proto.IntRange) =>
  toResultFilter({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], playTime });

/** What the gRPC loader can hand over for an unset field. */
const unset = null as unknown as undefined;

describe('the publish-year filter (#719)', () => {
  it('keeps a game whose publish year is within the range, both bounds inclusive', () => {
    const nineties = range({ min: 1990, max: 2000 });

    expect([1990, 1995, 2000].map((year) => matchesFilter(game(year), nineties))).toEqual([true, true, true]);
    expect([1989, 2001].map((year) => matchesFilter(game(year), nineties))).toEqual([false, false]);
  });

  it('narrows by one bound alone, and takes negative years', () => {
    expect(matchesFilter(game(-2200), range({ max: 0 }))).toBe(true);
    expect(matchesFilter(game(-2200), range({ min: 1 }))).toBe(false);
    expect(matchesFilter(game(2024), range({ min: 1 }))).toBe(true);
  });

  it('drops a game with no publish year unless the range includes unknown ones', () => {
    expect(matchesFilter(game(undefined), range({ min: 1990 }))).toBe(false);
    expect(matchesFilter(game(undefined), range({ min: 1990, includeUnknown: false }))).toBe(false);
    expect(matchesFilter(game(undefined), range({ min: 1990, includeUnknown: true }))).toBe(true);
  });

  it('still drops a dated game outside the range when it includes unknown ones', () => {
    expect(matchesFilter(game(1989), range({ min: 1990, includeUnknown: true }))).toBe(false);
  });

  it('reads a range with no bound as no year filter, whatever it says of unknown ones', () => {
    const filter = toResultFilter({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      publishYear: { includeUnknown: true },
    });

    expect(filter.publishYear).toBeUndefined();
    expect(matchesFilter(game(undefined), filter)).toBe(true);
  });

  it('sends the publish year only to a DataGateway that narrows by it', () => {
    const filter = {
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      publishYear: { min: 1990, includeUnknown: false },
    };

    expect(filterFor(filter, [SearchFilterAxis.PublishYear])).toEqual({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      publishYear: { min: 1990 },
    });
    expect(filterFor(filter, [SearchFilterAxis.ContentType])).toBeUndefined();
  });

  it('sends a range that keeps unknown years as it is, and none with no bound', () => {
    const axes = [SearchFilterAxis.PublishYear];

    expect(
      filterFor(
        {
          platformTypes: [],
          contentTypes: [],
          gameTypes: [],
          excludedGameTypes: [],
          publishYear: { max: 2000, includeUnknown: true },
        },
        axes,
      ),
    ).toEqual({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      publishYear: { max: 2000, includeUnknown: true },
    });
    expect(
      filterFor(
        {
          platformTypes: [],
          contentTypes: [],
          gameTypes: [],
          excludedGameTypes: [],
          publishYear: { includeUnknown: true },
        },
        axes,
      ),
    ).toBeUndefined();
  });
});

// A game night's range is everyone who might come, so a game must support
// every count in it, not just one of them (#869).
describe('the player-count filter (#869)', () => {
  it('keeps a game that supports every count in the range', () => {
    expect(matchesFilter(forPlayers(2, 6), players({ min: 3, max: 5 }))).toBe(true);
    expect(matchesFilter(forPlayers(2, 4), players({ min: 3, max: 5 }))).toBe(false);
  });

  it('reads one bound alone as one count', () => {
    expect(matchesFilter(forPlayers(2, 6), players({ min: 5 }))).toBe(true);
    expect(matchesFilter(forPlayers(2, 4), players({ min: 5 }))).toBe(false);
    expect(matchesFilter(forPlayers(6, 8), players({ min: 5 }))).toBe(false);
    expect(matchesFilter(forPlayers(2, 4), players({ max: 2 }))).toBe(true);
    expect(matchesFilter(forPlayers(3, 5), players({ max: 2 }))).toBe(false);
    expect(matchesFilter(forPlayers(1, 1), players({ max: 2 }))).toBe(false);
  });

  it('treats a game missing either count as unknown', () => {
    expect(matchesFilter(forPlayers(2), players({ min: 2 }))).toBe(false);
    expect(matchesFilter(forPlayers(undefined, 4), players({ max: 4 }))).toBe(false);
    expect(matchesFilter(forPlayers(2), players({ min: 2, includeUnknown: true }))).toBe(true);
  });

  it('still drops a game whose counts miss the range when it keeps unknown ones', () => {
    expect(matchesFilter(forPlayers(2, 4), players({ min: 5, includeUnknown: true }))).toBe(false);
  });

  it('reads a count the gRPC loader sent as null as missing', () => {
    expect(matchesFilter(forPlayers(unset, 6), players({ min: 2 }))).toBe(false);
  });
});

// A play time has to fit the time there is, so a game's whole play time lies
// within the range, and a bound left out doesn't narrow that side (#869).
describe('the play-time filter (#869)', () => {
  it('keeps a game whose whole play time fits the range', () => {
    expect(matchesFilter(playing(30, 60), minutes({ max: 60 }))).toBe(true);
    expect(matchesFilter(playing(30, 60), minutes({ min: 30, max: 90 }))).toBe(true);
    expect(matchesFilter(playing(30, 120), minutes({ max: 60 }))).toBe(false);
  });

  it('reads a game with one time as that time at both ends', () => {
    expect(matchesFilter(playing(60), minutes({ max: 90 }))).toBe(true);
    expect(matchesFilter(playing(60), minutes({ max: 45 }))).toBe(false);
    expect(matchesFilter(playing(undefined, 60), minutes({ min: 75 }))).toBe(false);
  });

  it('drops a game with no play time unless the range keeps unknown ones', () => {
    expect(matchesFilter(playing(), minutes({ max: 90 }))).toBe(false);
    expect(matchesFilter(playing(), minutes({ max: 90, includeUnknown: true }))).toBe(true);
    expect(matchesFilter(playing(30, 120), minutes({ max: 90, includeUnknown: true }))).toBe(false);
  });

  it('reads a time the gRPC loader sent as null as missing', () => {
    expect(matchesFilter(playing(unset, 60), minutes({ min: 30 }))).toBe(true);
    expect(matchesFilter(playing(unset, unset), minutes({ max: 90 }))).toBe(false);
  });
});

// Neither range is coverage. Declaring one promises that a DataGateway's
// results carry the value and that its search narrows by it, so without it a
// search that keeps no unknown values can't count on any result passing (#869).
describe("the filters a DataGateway can't apply (#869)", () => {
  it('sends player count and play time only to a DataGateway that declares each', () => {
    const filter: proto.SearchFilter = {
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { min: 4, includeUnknown: false },
      playTime: { max: 60, includeUnknown: true },
    };

    expect(filterFor(filter, [SearchFilterAxis.PlayerCount])).toEqual({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { min: 4, max: 4 },
    });
    expect(filterFor(filter, [SearchFilterAxis.PlayTime])).toEqual({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playTime: { max: 60, includeUnknown: true },
    });
    expect(filterFor(filter, [SearchFilterAxis.PublishYear])).toBeUndefined();
  });

  // A bound alone is one count, so the ways of writing one count are one
  // search: sent alike, they key one cache entry and cost one upstream call.
  // A play time's missing bound doesn't narrow, so it stays missing (#869).
  it('sends a player count given by one bound as both bounds, and a play time as given', () => {
    const axes = [SearchFilterAxis.PlayerCount, SearchFilterAxis.PlayTime];
    const sent = (playerCount: proto.IntRange, playTime?: proto.IntRange) =>
      filterFor(
        { platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], playerCount, playTime },
        axes,
      );

    expect(sent({ min: 5 })?.playerCount).toEqual({ min: 5, max: 5 });
    expect(sent({ max: 5 })?.playerCount).toEqual({ min: 5, max: 5 });
    expect(sent({ min: 5, max: 5 })?.playerCount).toEqual({ min: 5, max: 5 });
    expect(sent({ max: 5, includeUnknown: true })?.playerCount).toEqual({ min: 5, max: 5, includeUnknown: true });
    expect(sent({ min: 3, max: 5 }, { min: 30 })).toEqual({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { min: 3, max: 5 },
      playTime: { min: 30 },
    });
  });

  it('names each range a DataGateway does not declare', () => {
    const filter = toResultFilter({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { min: 4 },
      playTime: { max: 60 },
    });

    expect(unfilterableAxes(filter, [])).toEqual([SearchFilterAxis.PlayerCount, SearchFilterAxis.PlayTime]);
    expect(unfilterableAxes(filter, [SearchFilterAxis.PlayTime])).toEqual([SearchFilterAxis.PlayerCount]);
    expect(unfilterableAxes(filter, [SearchFilterAxis.PlayerCount, SearchFilterAxis.PlayTime])).toEqual([]);
  });

  it('names none that keeps unknown values', () => {
    const filter = toResultFilter({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { min: 4, includeUnknown: true },
      playTime: { max: 60, includeUnknown: true },
    });

    expect(unfilterableAxes(filter, [])).toEqual([]);
  });

  it('names none for a range with no bound', () => {
    const filter = toResultFilter({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount: { includeUnknown: true },
      playTime: { includeUnknown: false },
    });

    expect(unfilterableAxes(filter, [])).toEqual([]);
    expect(matchesFilter(game(), filter)).toBe(true);
  });

  it('never names publish year', () => {
    expect(unfilterableAxes(range({ min: 1990 }), [])).toEqual([]);
  });
});

describe('the game type filter (#1570)', () => {
  const { GAME_TYPE_BOARD_GAME: boardGame, GAME_TYPE_TRADING_CARD_GAME: tradingCardGame } = proto.GameType;
  const unspecified = proto.GameType.GAME_TYPE_UNSPECIFIED;
  const filter = (lists: Partial<proto.SearchFilter>): proto.SearchFilter => ({
    platformTypes: [],
    contentTypes: [],
    gameTypes: [],
    excludedGameTypes: [],
    ...lists,
  });
  const matches = (gameType: proto.GameType, lists: Partial<proto.SearchFilter>): boolean =>
    matchesFilter({ ...game(), gameType }, toResultFilter(filter(lists)));

  it('sends both lists, sorted and once each, only to a DataGateway that declares the axis', () => {
    const asked = filter({ gameTypes: [tradingCardGame, boardGame, boardGame], excludedGameTypes: [tradingCardGame] });

    expect(filterFor(asked, [SearchFilterAxis.GameType])).toEqual(
      filter({ gameTypes: [boardGame, tradingCardGame], excludedGameTypes: [tradingCardGame] }),
    );
    expect(filterFor(asked, [])).toBeUndefined();
  });

  it.each([
    ['a named type', boardGame, { gameTypes: [boardGame] }, true],
    ['a type not named', tradingCardGame, { gameTypes: [boardGame] }, false],
    ['no type, when types are named', unspecified, { gameTypes: [boardGame] }, false],
    ['a left-out type', tradingCardGame, { excludedGameTypes: [tradingCardGame] }, false],
    ['a type not left out', boardGame, { excludedGameTypes: [tradingCardGame] }, true],
    ['no type, when types are left out', unspecified, { excludedGameTypes: [tradingCardGame] }, true],
    [
      'a type this server predates, when types are left out',
      99 as unknown as proto.GameType,
      { excludedGameTypes: [tradingCardGame] },
      true,
    ],
    ['a type both named and left out', boardGame, { gameTypes: [boardGame], excludedGameTypes: [boardGame] }, false],
  ])('judges %s', (_label, gameType, lists, expected) => {
    expect(matches(gameType, lists)).toBe(expected);
  });
});

describe('the product filter (#1574)', () => {
  const { PRODUCT_KIND_BOOK: BOOK, PRODUCT_KIND_DECK: DECK, PRODUCT_KIND_OTHER: OTHER } = proto.ProductKind;
  const { PLATFORM_TYPE_TABLETOP: TABLETOP, PLATFORM_TYPE_PC: PC } = proto.PlatformType;
  const { GAME_TYPE_BOARD_GAME: BOARD_GAME, GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME: TTRPG } = proto.GameType;

  const product = (overrides: Partial<proto.ProductSearchData> = {}): proto.ProductSearchData => ({
    externalId: 'p',
    title: 'P',
    kind: BOOK,
    gameType: BOARD_GAME,
    gameLinks: [],
    versions: [],
    ...overrides,
  });

  const on = (platformType: proto.PlatformType) => product({ platform: { externalId: 'x', name: 'X', platformType } });

  const filtered = (overrides: Partial<proto.SearchFilter>) =>
    toResultFilter({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], ...overrides });

  const matches = (
    value: proto.ProductSearchData,
    overrides: Partial<proto.SearchFilter> = {},
    kinds: proto.ProductKind[] = [],
  ) => matchesProductFilter(value, filtered(overrides), kinds);

  it('keeps every product when the search names no filter and no kind', () => {
    expect(matches(product({ kind: DECK }))).toBe(true);
  });

  it('matches a game type list and an exclusion as a game does, an unclassified product passing only the exclusion', () => {
    const unclassified = product({ gameType: proto.GameType.GAME_TYPE_UNSPECIFIED });

    expect(matches(product(), { gameTypes: [BOARD_GAME] })).toBe(true);
    expect(matches(product(), { gameTypes: [TTRPG] })).toBe(false);
    expect(matches(product(), { excludedGameTypes: [BOARD_GAME] })).toBe(false);
    expect(matches(unclassified, { gameTypes: [BOARD_GAME] })).toBe(false);
    expect(matches(unclassified, { excludedGameTypes: [BOARD_GAME] })).toBe(true);
  });

  it('matches platform types by its one platform, and a product with none matches no list of them', () => {
    expect(matches(on(TABLETOP), { platformTypes: [TABLETOP] })).toBe(true);
    expect(matches(on(PC), { platformTypes: [TABLETOP] })).toBe(false);
    expect(matches(product(), { platformTypes: [TABLETOP] })).toBe(false);
  });

  it('matches a publish year as a game does', () => {
    const nineties = { min: 1990, max: 1999 };

    expect(matches(product({ yearPublished: 1995 }), { publishYear: nineties })).toBe(true);
    expect(matches(product({ yearPublished: 2001 }), { publishYear: nineties })).toBe(false);
    expect(matches(product(), { publishYear: nineties })).toBe(false);
    expect(matches(product(), { publishYear: { ...nineties, includeUnknown: true } })).toBe(true);
  });

  it('keeps only the kinds asked for', () => {
    expect(matches(product({ kind: BOOK }), {}, [BOOK, DECK])).toBe(true);
    expect(matches(product({ kind: OTHER }), {}, [BOOK, DECK])).toBe(false);
  });

  // A DataGateway sends OTHER, never UNSPECIFIED, so one that sends no kind
  // this server knows is read as that.
  it.each([
    ['unspecified', proto.ProductKind.PRODUCT_KIND_UNSPECIFIED],
    ['unknown to this server', 42 as unknown as proto.ProductKind],
    ['absent', unset as unknown as proto.ProductKind],
  ])('counts a product whose kind is %s as Other', (_label, kind) => {
    expect(matches(product({ kind }), {}, [OTHER])).toBe(true);
    expect(matches(product({ kind }), {}, [BOOK])).toBe(false);
  });

  // Products have no content type, player count or play time (#1572).
  it('ignores the filters that don’t apply to products', () => {
    expect(
      matches(product(), {
        contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
        playerCount: { min: 4 },
        playTime: { max: 60 },
      }),
    ).toBe(true);
  });

  it('cuts a search’s filter to the axes that apply to products, before it routes or is sent', () => {
    expect(
      productFilterOf({
        platformTypes: [TABLETOP],
        contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
        gameTypes: [TTRPG],
        excludedGameTypes: [BOARD_GAME],
        publishYear: { min: 1990 },
        playerCount: { min: 4 },
        playTime: { max: 60 },
      }),
    ).toEqual({
      platformTypes: [TABLETOP],
      contentTypes: [],
      gameTypes: [TTRPG],
      excludedGameTypes: [BOARD_GAME],
      publishYear: { min: 1990 },
    });
    expect(productFilterOf(undefined)).toBeUndefined();
  });
});
