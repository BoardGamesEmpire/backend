import * as proto from '@boardgamesempire/proto-gateway';
import { status } from '@grpc/grpc-js';
import { firstValueFrom, lastValueFrom, toArray } from 'rxjs';
import { InMemoryGatewayDriver } from './in-memory-gateway.driver.js';
import { runDataGatewayDriverContract } from './run-data-gateway-driver-contract.js';

const {
  SEARCH_FILTER_AXIS_PLATFORM_TYPE: PLATFORM_TYPE_AXIS,
  SEARCH_FILTER_AXIS_CONTENT_TYPE: CONTENT_TYPE_AXIS,
  SEARCH_FILTER_AXIS_GAME_TYPE: GAME_TYPE_AXIS,
  SEARCH_FILTER_AXIS_PUBLISH_YEAR: PUBLISH_YEAR_AXIS,
  SEARCH_FILTER_AXIS_PLAYER_COUNT: PLAYER_COUNT_AXIS,
  SEARCH_FILTER_AXIS_PLAY_TIME: PLAY_TIME_AXIS,
} = proto.SearchFilterAxis;
const { PLATFORM_TYPE_TABLETOP: TABLETOP, PLATFORM_TYPE_PC: PC } = proto.PlatformType;
const {
  CONTENT_TYPE_BASE_GAME: BASE_GAME,
  CONTENT_TYPE_EXPANSION: EXPANSION,
  CONTENT_TYPE_UNSPECIFIED: UNSPECIFIED,
} = proto.ContentType;

const knownGame = {
  externalId: 'bgg-13',
  name: 'Catan',
  crossReferences: [{ upstream: proto.Upstream.UPSTREAM_STEAM, id: '544730' }],
} as unknown as proto.GameData;
const searchHit = {
  externalId: 'bgg-13',
  name: 'Catan',
  crossReferences: [{ upstream: proto.Upstream.UPSTREAM_STEAM, id: '544730' }],
} as unknown as proto.GameSearchData;

/** A search result of `contentType`, on platforms of `platformTypes`. */
const hit = (
  externalId: string,
  contentType: proto.ContentType,
  platformTypes: proto.PlatformType[],
): proto.GameSearchData => ({
  externalId,
  title: externalId,
  contentType,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  availablePlatforms: platformTypes.map((platformType) => ({
    externalId: platformType,
    name: platformType,
    platformType,
  })),
  availableReleases: [],
  baseGameExternalIds: [],
  crossReferences: [],
});

/** An upstream account the driver finds by its username, `Ada` (#1226). */
const ada: proto.UpstreamAccountData = {
  externalId: '4217',
  displayName: 'Ada',
  profileUrl: 'https://boardgamegeek.com/user/Ada',
};

const catan = hit('catan', BASE_GAME, [TABLETOP]);
const seafarers = hit('seafarers', EXPANSION, [TABLETOP]);
const catanUniverse = hit('catan-universe', BASE_GAME, [PC]);
const unclassified = hit('unclassified', UNSPECIFIED, []);

/** A product of `kind` with a game type, or none, and one version. */
const product = (
  externalId: string,
  kind: proto.ProductKind,
  gameType = proto.GameType.GAME_TYPE_BOARD_GAME,
): proto.ProductData => ({
  externalId,
  title: externalId,
  kind,
  gameType,
  platform: { externalId: 'tabletop', name: 'Tabletop', platformType: TABLETOP },
  yearPublished: 2020,
  designers: [],
  artists: [],
  publishers: [],
  gameLinks: [{ gameExternalId: 'catan', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS }],
  versions: [{ externalId: `${externalId}-v1`, title: externalId, languages: [], publishers: [] }],
});

const rulebook = product('rulebook', proto.ProductKind.PRODUCT_KIND_BOOK);
const dice = product('dice', proto.ProductKind.PRODUCT_KIND_ACCESSORY, proto.GameType.GAME_TYPE_UNSPECIFIED);
const searchProduct = (data: proto.ProductData): proto.ProductSearchData => ({ ...data });

runDataGatewayDriverContract('InMemoryGatewayDriver', () => ({
  driver: new InMemoryGatewayDriver({
    games: [knownGame],
    searchResults: [searchHit],
    expansionsByBaseExternalId: { 'bgg-13': [searchHit] },
    families: { 'family-1': [catan, seafarers, catanUniverse, unclassified] },
    languages: [{ value: 'en-US', format: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47 }],
    platforms: [{ externalId: 'tabletop', name: 'Tabletop', platformType: TABLETOP }],
    categories: [{ externalId: '1009', name: 'Abstract Strategy' }],
    mechanics: [{ externalId: '2082', name: 'Worker Placement' }],
    coverage: {
      platformTypes: [TABLETOP],
      contentTypes: [BASE_GAME, EXPANSION],
      gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME],
    },
    filterableAxes: [
      PLATFORM_TYPE_AXIS,
      CONTENT_TYPE_AXIS,
      PUBLISH_YEAR_AXIS,
      PLAYER_COUNT_AXIS,
      PLAY_TIME_AXIS,
      GAME_TYPE_AXIS,
    ],
    upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
    upstreamAccountsByUsername: { Ada: ada },
    products: [rulebook, dice],
    productSearchResults: [searchProduct(rulebook), searchProduct(dice)],
    productsByGameExternalId: { catan: [searchProduct(rulebook), searchProduct(dice)] },
  }),
  capabilities: [
    proto.Capability.CAPABILITY_SEARCH,
    proto.Capability.CAPABILITY_FETCH,
    proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
    proto.Capability.CAPABILITY_LIST_LANGUAGES,
    proto.Capability.CAPABILITY_LIST_PLATFORMS,
    proto.Capability.CAPABILITY_LIST_CATEGORIES,
    proto.Capability.CAPABILITY_LIST_MECHANICS,
    proto.Capability.CAPABILITY_FETCH_GAMES,
    proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
    proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
    proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
    proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
    proto.Capability.CAPABILITY_FETCH_PRODUCT,
  ],
  filterableAxes: [
    PLATFORM_TYPE_AXIS,
    CONTENT_TYPE_AXIS,
    PUBLISH_YEAR_AXIS,
    PLAYER_COUNT_AXIS,
    PLAY_TIME_AXIS,
    GAME_TYPE_AXIS,
  ],
  upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
  knownFamilyExternalId: 'family-1',
  knownExternalId: 'bgg-13',
  unknownExternalId: 'no-such-id',
  knownUsername: 'Ada',
  unknownUsername: 'nobody-by-this-name',
  searchQuery: 'catan',
  productSearchQuery: 'catan',
  knownProductExternalId: 'rulebook',
  unknownProductExternalId: 'no-such-product',
  knownProductVersionExternalId: 'rulebook-v1',
  knownProductGameExternalId: 'catan',
}));

// It narrows by an axis its coverage lists nothing on, so the filtered search
// still runs, on a value of the contract's own.
runDataGatewayDriverContract('InMemoryGatewayDriver narrowing by an axis it covers nothing on', () => ({
  driver: new InMemoryGatewayDriver({
    searchResults: [searchHit],
    capabilities: [proto.Capability.CAPABILITY_SEARCH],
    filterableAxes: [CONTENT_TYPE_AXIS],
  }),
  capabilities: [proto.Capability.CAPABILITY_SEARCH],
  filterableAxes: [CONTENT_TYPE_AXIS],
  knownExternalId: 'bgg-13',
  unknownExternalId: 'no-such-id',
  searchQuery: 'catan',
}));

// Every operation but fetch answers UNIMPLEMENTED here, so this passes only
// if the suite leaves out the operations a driver doesn't declare.
runDataGatewayDriverContract('InMemoryGatewayDriver declaring only fetch', () => ({
  driver: new InMemoryGatewayDriver({ games: [knownGame], capabilities: [proto.Capability.CAPABILITY_FETCH] }),
  capabilities: [proto.Capability.CAPABILITY_FETCH],
  filterableAxes: [],
  knownExternalId: 'bgg-13',
  unknownExternalId: 'no-such-id',
  searchQuery: 'catan',
}));

// A batch limit of one is a valid declaration, so the suite must never send
// such a driver two distinct IDs in one FetchGames call (#925).
runDataGatewayDriverContract('InMemoryGatewayDriver fetching one game per FetchGames call', () => ({
  driver: new InMemoryGatewayDriver({
    games: [knownGame],
    capabilities: [proto.Capability.CAPABILITY_FETCH, proto.Capability.CAPABILITY_FETCH_GAMES],
    fetchGamesMaxIds: 1,
  }),
  capabilities: [proto.Capability.CAPABILITY_FETCH, proto.Capability.CAPABILITY_FETCH_GAMES],
  filterableAxes: [],
  knownExternalId: 'bgg-13',
  unknownExternalId: 'no-such-id',
  searchQuery: 'catan',
}));

describe('InMemoryGatewayDriver search filter', () => {
  const searchResults = [catan, seafarers, catanUniverse, unclassified];

  const search = (driver: InMemoryGatewayDriver, filter: proto.SearchFilter) =>
    lastValueFrom(driver.searchGames({ correlationId: 'x', query: 'catan', filter }).pipe(toArray()));

  const externalIds = (frames: proto.GatewaySearchResult[]) =>
    frames.flatMap((frame) => (frame.game ? [frame.game.externalId] : []));

  it('narrows by each axis it declares, and never matches an unknown value', async () => {
    const driver = new InMemoryGatewayDriver({
      searchResults,
      filterableAxes: [PLATFORM_TYPE_AXIS, CONTENT_TYPE_AXIS],
    });

    await expect(
      search(driver, { platformTypes: [TABLETOP], contentTypes: [], gameTypes: [], excludedGameTypes: [] }).then(
        externalIds,
      ),
    ).resolves.toEqual(['catan', 'seafarers']);
    await expect(
      search(driver, {
        platformTypes: [TABLETOP, PC],
        contentTypes: [BASE_GAME],
        gameTypes: [],
        excludedGameTypes: [],
      }).then(externalIds),
    ).resolves.toEqual(['catan', 'catan-universe']);
    await expect(
      search(driver, { platformTypes: [], contentTypes: [UNSPECIFIED], gameTypes: [], excludedGameTypes: [] }).then(
        externalIds,
      ),
    ).resolves.toEqual([]);
  });

  it('ignores an axis it doesn’t declare', async () => {
    const driver = new InMemoryGatewayDriver({ searchResults, filterableAxes: [CONTENT_TYPE_AXIS] });

    await expect(
      search(driver, { platformTypes: [PC], contentTypes: [EXPANSION], gameTypes: [], excludedGameTypes: [] }).then(
        externalIds,
      ),
    ).resolves.toEqual(['seafarers']);
  });

  it('applies a publish-year range on the axis it declares (#719)', async () => {
    const dated = (externalId: string, yearPublished?: number) => ({ ...catan, externalId, yearPublished });
    const searchResults = [dated('old', 1995), dated('new', 2010), dated('undated')];
    const declaring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [PUBLISH_YEAR_AXIS] });
    const ignoring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [CONTENT_TYPE_AXIS] });
    const byYear = (publishYear: proto.IntRange) => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      publishYear,
    });

    await expect(search(declaring, byYear({ min: 2000 })).then(externalIds)).resolves.toEqual(['new']);
    await expect(search(declaring, byYear({ max: 1995, includeUnknown: true })).then(externalIds)).resolves.toEqual([
      'old',
      'undated',
    ]);
    await expect(search(declaring, byYear({ includeUnknown: false })).then(externalIds)).resolves.toEqual([
      'old',
      'new',
      'undated',
    ]);
    await expect(search(ignoring, byYear({ min: 2000 })).then(externalIds)).resolves.toEqual(['old', 'new', 'undated']);
  });

  it('applies both game type lists on the axis it declares (#1570)', async () => {
    const { GAME_TYPE_BOARD_GAME: board, GAME_TYPE_TRADING_CARD_GAME: cards } = proto.GameType;
    const typed = (externalId: string, gameType: proto.GameType) => ({ ...catan, externalId, gameType });
    const searchResults = [
      typed('board', board),
      typed('cards', cards),
      typed('untyped', proto.GameType.GAME_TYPE_UNSPECIFIED),
    ];
    const declaring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [GAME_TYPE_AXIS] });
    const ignoring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [CONTENT_TYPE_AXIS] });
    const byType = (gameTypes: proto.GameType[], excludedGameTypes: proto.GameType[]) => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes,
      excludedGameTypes,
    });

    await expect(search(declaring, byType([board], [])).then(externalIds)).resolves.toEqual(['board']);
    await expect(search(declaring, byType([], [cards])).then(externalIds)).resolves.toEqual(['board', 'untyped']);
    await expect(search(ignoring, byType([board], [])).then(externalIds)).resolves.toEqual([
      'board',
      'cards',
      'untyped',
    ]);
  });

  // A bound alone is one count, and a game missing either count is unknown (#869).
  it('applies a player-count range on the axis it declares (#869)', async () => {
    const counted = (externalId: string, minPlayers?: number | null, maxPlayers?: number | null) =>
      ({ ...catan, externalId, minPlayers, maxPlayers }) as proto.GameSearchData;
    const searchResults = [counted('two-four', 2, 4), counted('two-six', 2, 6), counted('two-unknown', 2, null)];
    const declaring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [PLAYER_COUNT_AXIS] });
    const ignoring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [PLAY_TIME_AXIS] });
    const byCount = (playerCount: proto.IntRange) => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playerCount,
    });

    await expect(search(declaring, byCount({ min: 5 })).then(externalIds)).resolves.toEqual(['two-six']);
    await expect(search(declaring, byCount({ min: 3, max: 4 })).then(externalIds)).resolves.toEqual([
      'two-four',
      'two-six',
    ]);
    await expect(search(declaring, byCount({ max: 6, includeUnknown: true })).then(externalIds)).resolves.toEqual([
      'two-six',
      'two-unknown',
    ]);
    await expect(search(declaring, byCount({ includeUnknown: false })).then(externalIds)).resolves.toEqual([
      'two-four',
      'two-six',
      'two-unknown',
    ]);
    await expect(search(ignoring, byCount({ min: 5 })).then(externalIds)).resolves.toEqual([
      'two-four',
      'two-six',
      'two-unknown',
    ]);
  });

  // A game with one play time plays that long, and a bound left out doesn't narrow that side (#869).
  it('applies a play-time range on the axis it declares (#869)', async () => {
    const timed = (externalId: string, minPlaytime?: number | null, maxPlaytime?: number | null) =>
      ({ ...catan, externalId, minPlaytime, maxPlaytime }) as proto.GameSearchData;
    const searchResults = [
      timed('short', 30, 60),
      timed('long', 30, 120),
      timed('one-time', 60),
      timed('untimed', null),
    ];
    const declaring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [PLAY_TIME_AXIS] });
    const ignoring = new InMemoryGatewayDriver({ searchResults, filterableAxes: [PLAYER_COUNT_AXIS] });
    const byTime = (playTime: proto.IntRange) => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      playTime,
    });

    await expect(search(declaring, byTime({ max: 90 })).then(externalIds)).resolves.toEqual(['short', 'one-time']);
    await expect(search(declaring, byTime({ min: 45 })).then(externalIds)).resolves.toEqual(['one-time']);
    await expect(search(declaring, byTime({ min: 45, includeUnknown: true })).then(externalIds)).resolves.toEqual([
      'one-time',
      'untimed',
    ]);
    await expect(search(declaring, byTime({ includeUnknown: false })).then(externalIds)).resolves.toEqual([
      'short',
      'long',
      'one-time',
      'untimed',
    ]);
    await expect(search(ignoring, byTime({ max: 90 })).then(externalIds)).resolves.toEqual([
      'short',
      'long',
      'one-time',
      'untimed',
    ]);

    // A game with only a maximum plays that long too: it stands for the missing minimum.
    const maxOnly = new InMemoryGatewayDriver({
      searchResults: [timed('max-only', undefined, 60)],
      filterableAxes: [PLAY_TIME_AXIS],
    });

    await expect(search(maxOnly, byTime({ min: 45 })).then(externalIds)).resolves.toEqual(['max-only']);
    await expect(search(maxOnly, byTime({ min: 75 })).then(externalIds)).resolves.toEqual([]);
  });

  it('declares the coverage and filterable axes it is given', async () => {
    const coverage = { platformTypes: [TABLETOP], contentTypes: [BASE_GAME], gameTypes: [] };
    const driver = new InMemoryGatewayDriver({ coverage, filterableAxes: [CONTENT_TYPE_AXIS] });

    await expect(firstValueFrom(driver.describe({}))).resolves.toMatchObject({
      coverage,
      filterableAxes: [CONTENT_TYPE_AXIS],
    });
  });
});

// The coordinator caches an expansion list only once SOURCE_DONE arrives, so
// the reference driver ends every list with one, empty or not (#1778).
describe('InMemoryGatewayDriver fetchExpansions', () => {
  const driver = new InMemoryGatewayDriver({ expansionsByBaseExternalId: { 'bgg-13': [searchHit] } });
  const expansions = (baseExternalId: string) =>
    lastValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId }).pipe(toArray()));

  it('streams the base game’s expansions as RESULT frames, then SOURCE_DONE (#1778)', async () => {
    await expect(expansions('bgg-13')).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RESULT, game: searchHit },
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
    ]);
  });

  it.each(['no-such-id', 'constructor'])(
    'answers a base game with no expansions SOURCE_DONE alone, here %s (#1778)',
    async (baseExternalId) => {
      await expect(expansions(baseExternalId)).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
    },
  );
});

// A throttled DataGateway answers in-band, never as an errored stream (#925).
describe('InMemoryGatewayDriver fetchFamilyGames (#1450)', () => {
  const games = [catan, seafarers, catanUniverse, unclassified];
  const driver = new InMemoryGatewayDriver({ families: { 'family-1': games } });
  const page = (familyExternalId: string, limit: number, offset: number) =>
    lastValueFrom(driver.fetchFamilyGames({ correlationId: 'c', familyExternalId, limit, offset }).pipe(toArray()));

  it('streams the page from the offset, then SOURCE_DONE with the number of games in the family', async () => {
    const frames = await page('family-1', 2, 1);

    expect(frames.map((frame) => frame.game?.externalId)).toEqual(['seafarers', 'catan-universe', undefined]);
    expect(frames[frames.length - 1]).toEqual({
      correlationId: 'c',
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      total: 4,
    });
  });

  it('answers an offset past the end SOURCE_DONE alone, with the total', async () => {
    await expect(page('family-1', 20, 10)).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 4 },
    ]);
  });

  it('answers a family it does not know SOURCE_DONE with a total of 0', async () => {
    await expect(page('nope', 20, 0)).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
    ]);
  });

  it('answers UNIMPLEMENTED when it does not declare FetchFamilyGames', async () => {
    const undeclared = new InMemoryGatewayDriver({
      families: { 'family-1': games },
      capabilities: [proto.Capability.CAPABILITY_FETCH],
    });

    await expect(
      firstValueFrom(
        undeclared.fetchFamilyGames({ correlationId: 'c', familyExternalId: 'family-1', limit: 20, offset: 0 }),
      ),
    ).rejects.toMatchObject({ code: status.UNIMPLEMENTED });
  });
});

describe('InMemoryGatewayDriver throttling', () => {
  const driver = () => new InMemoryGatewayDriver({ games: [knownGame], throttledExternalIds: { slow: 5_000 } });

  it('answers a throttled id RATE_LIMITED with its wait and no game on fetchGame', async () => {
    await expect(firstValueFrom(driver().fetchGame({ correlationId: 'c', externalId: 'slow' }))).resolves.toEqual({
      correlationId: 'c',
      status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
      retryAfterMs: 5_000,
    });
  });

  // Object.prototype's members must not read as throttled (#1572).
  it('answers an id named like an object member NOT_FOUND on fetchGame, not throttled', async () => {
    await expect(
      firstValueFrom(driver().fetchGame({ correlationId: 'c', externalId: 'constructor' })),
    ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
  });

  it('answers a throttled id RATE_LIMITED with its wait on fetchGames', async () => {
    const answers = await lastValueFrom(
      driver()
        .fetchGames({ correlationId: 'c', externalIds: ['bgg-13', 'slow'] })
        .pipe(toArray()),
    );

    expect(answers).toEqual([
      expect.objectContaining({ externalId: 'bgg-13', status: proto.ResultStatus.RESULT_STATUS_RESULT }),
      {
        correlationId: 'c',
        externalId: 'slow',
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs: 5_000,
      },
    ]);
  });

  // A throttled search ends as any search does, so a consumer sees SOURCE_DONE (#925).
  it('answers a throttled search with RATE_LIMITED and its wait, then SOURCE_DONE', async () => {
    const throttled = new InMemoryGatewayDriver({ searchResults: [searchHit], throttledStreamRetryAfterMs: 5_000 });

    await expect(
      lastValueFrom(throttled.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray())),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 5_000 },
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
    ]);
  });

  it('answers a throttled expansion list with RATE_LIMITED and its wait alone', async () => {
    const throttled = new InMemoryGatewayDriver({
      expansionsByBaseExternalId: { 'bgg-13': [searchHit] },
      throttledStreamRetryAfterMs: 5_000,
    });

    await expect(
      lastValueFrom(throttled.fetchExpansions({ correlationId: 'c', baseExternalId: 'bgg-13' }).pipe(toArray())),
    ).resolves.toEqual([
      { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 5_000 },
    ]);
  });

  it('declares FetchGames with a batch limit of 50 unless given one', async () => {
    await expect(firstValueFrom(new InMemoryGatewayDriver().describe({}))).resolves.toMatchObject({
      fetchGamesMaxIds: 50,
    });
    await expect(
      firstValueFrom(new InMemoryGatewayDriver({ fetchGamesMaxIds: 2 }).describe({})),
    ).resolves.toMatchObject({ fetchGamesMaxIds: 2 });
  });

  it('declares no batch limit when it doesn’t declare FetchGames', async () => {
    const described = await firstValueFrom(
      new InMemoryGatewayDriver({ capabilities: [proto.Capability.CAPABILITY_FETCH] }).describe({}),
    );

    expect(described.fetchGamesMaxIds).toBeUndefined();
  });
});

// Linking an upstream account by username asks a DataGateway whether the
// account exists (#1226).
describe('InMemoryGatewayDriver findUpstreamAccount', () => {
  const driver = () =>
    new InMemoryGatewayDriver({
      upstreamAccountsByUsername: { Ada: ada },
      throttledUpstreamAccountKeys: { 'busy-name': 5_000 },
    });

  it('finds an upstream account by its username', async () => {
    await expect(
      firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', username: 'Ada' })),
    ).resolves.toEqual({ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RESULT, account: ada });
  });

  it('finds an upstream account by its external id', async () => {
    await expect(
      firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', externalId: '4217' })),
    ).resolves.toEqual({ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RESULT, account: ada });
  });

  it('answers a username nobody has NOT_FOUND, with no account', async () => {
    await expect(
      firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', username: 'nobody' })),
    ).resolves.toEqual({ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
  });

  // A throttled DataGateway answers in-band, never as an errored stream (#925).
  it('answers a throttled username RATE_LIMITED with its wait and no account', async () => {
    await expect(
      firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', username: 'busy-name' })),
    ).resolves.toEqual({
      correlationId: 'c',
      status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
      retryAfterMs: 5_000,
    });
  });

  // The throttled keys are a plain record: a key that names one of
  // Object.prototype's members must not read as throttled.
  it('answers a username named like an object member NOT_FOUND, not throttled', async () => {
    await expect(
      firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', username: 'constructor' })),
    ).resolves.toEqual({ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
  });

  it.each([
    ['neither key', {}],
    ['an empty username', { username: '' }],
    ['an empty external id', { externalId: '' }],
    ['both keys', { username: 'Ada', externalId: '4217' }],
  ])('refuses a request naming %s with INVALID_ARGUMENT', async (_label, key) => {
    await expect(firstValueFrom(driver().findUpstreamAccount({ correlationId: 'c', ...key }))).rejects.toMatchObject({
      code: status.INVALID_ARGUMENT,
    });
  });

  it('answers UNIMPLEMENTED when it does not declare FindUpstreamAccount', async () => {
    const fetchOnly = new InMemoryGatewayDriver({
      upstreamAccountsByUsername: { Ada: ada },
      capabilities: [proto.Capability.CAPABILITY_FETCH],
    });

    await expect(
      firstValueFrom(fetchOnly.findUpstreamAccount({ correlationId: 'c', username: 'Ada' })),
    ).rejects.toMatchObject({ code: status.UNIMPLEMENTED });
  });
});

describe('InMemoryGatewayDriver upstream', () => {
  it('declares the upstream it is given (#925)', async () => {
    const driver = new InMemoryGatewayDriver({ upstream: proto.Upstream.UPSTREAM_STEAM });

    await expect(firstValueFrom(driver.describe({}))).resolves.toMatchObject({
      upstream: proto.Upstream.UPSTREAM_STEAM,
    });
  });

  it('declares no upstream unless given one (#925)', async () => {
    await expect(firstValueFrom(new InMemoryGatewayDriver().describe({}))).resolves.toMatchObject({
      upstream: proto.Upstream.UPSTREAM_UNSPECIFIED,
    });
  });
});

describe('InMemoryGatewayDriver capabilities', () => {
  it('declares the operations it is given', async () => {
    const driver = new InMemoryGatewayDriver({ capabilities: [proto.Capability.CAPABILITY_FETCH] });

    await expect(firstValueFrom(driver.describe({}))).resolves.toMatchObject({
      capabilities: [proto.Capability.CAPABILITY_FETCH],
    });
  });

  it('answers an operation it does not declare with UNIMPLEMENTED, and serves the ones it does', async () => {
    const driver = new InMemoryGatewayDriver({
      games: [knownGame],
      searchResults: [searchHit],
      capabilities: [proto.Capability.CAPABILITY_FETCH],
    });

    await expect(firstValueFrom(driver.searchGames({ correlationId: 'x', query: 'catan' }))).rejects.toMatchObject({
      code: status.UNIMPLEMENTED,
    });
    await expect(
      firstValueFrom(driver.fetchExpansions({ correlationId: 'x', baseExternalId: 'bgg-13' })),
    ).rejects.toMatchObject({ code: status.UNIMPLEMENTED });
    await expect(firstValueFrom(driver.listLanguages({ correlationId: 'x' }))).rejects.toMatchObject({
      code: status.UNIMPLEMENTED,
    });
    await expect(firstValueFrom(driver.fetchGame({ correlationId: 'x', externalId: 'bgg-13' }))).resolves.toMatchObject(
      { game: knownGame },
    );
  });
  it('answers UNIMPLEMENTED for a list it does not declare', async () => {
    const driver = new InMemoryGatewayDriver({
      platforms: [{ externalId: 'tabletop', name: 'Tabletop', platformType: TABLETOP }],
      capabilities: [proto.Capability.CAPABILITY_FETCH],
    });

    await expect(firstValueFrom(driver.listPlatforms({ correlationId: 'x' }))).rejects.toMatchObject({
      code: status.UNIMPLEMENTED,
    });
    await expect(firstValueFrom(driver.listCategories({ correlationId: 'x' }))).rejects.toMatchObject({
      code: status.UNIMPLEMENTED,
    });
    await expect(firstValueFrom(driver.listMechanics({ correlationId: 'x' }))).rejects.toMatchObject({
      code: status.UNIMPLEMENTED,
    });
  });
});

describe('InMemoryGatewayDriver failure injection', () => {
  it('errors every RPC after failWith and recovers after restore', async () => {
    const driver = new InMemoryGatewayDriver({ games: [knownGame] });

    driver.failWith(new Error('boom'));
    await expect(firstValueFrom(driver.fetchGame({ correlationId: 'x', externalId: 'bgg-13' }))).rejects.toThrow(
      'boom',
    );

    driver.restore();
    const response = await firstValueFrom(driver.fetchGame({ correlationId: 'x', externalId: 'bgg-13' }));
    expect(response.game?.externalId).toBe('bgg-13');
  });

  it('errors describe after failWith too', async () => {
    const driver = new InMemoryGatewayDriver();

    driver.failWith(new Error('boom'));

    await expect(firstValueFrom(driver.describe({}))).rejects.toThrow('boom');
  });

  it('answers an operation it does not declare with the injected failure, not UNIMPLEMENTED', async () => {
    // A DataGateway that can't be reached can't say what it doesn't implement.
    const driver = new InMemoryGatewayDriver({ capabilities: [proto.Capability.CAPABILITY_FETCH] });

    driver.failWith(new Error('boom'));

    await expect(firstValueFrom(driver.searchGames({ correlationId: 'x', query: 'catan' }))).rejects.toThrow('boom');
  });

  it('tracks disposal', () => {
    const driver = new InMemoryGatewayDriver();

    expect(driver.disposed).toBe(false);
    driver.dispose();
    driver.dispose();
    expect(driver.disposed).toBe(true);
  });
});

describe('InMemoryGatewayDriver product lists (#1572)', () => {
  const books = ['a', 'b'].map((id) => product(id, proto.ProductKind.PRODUCT_KIND_BOOK));
  const products = [dice, ...books].map(searchProduct);
  const page = {
    correlationId: 'x',
    gameExternalId: 'catan',
    limit: 2,
    offset: 0,
    productKinds: [proto.ProductKind.PRODUCT_KIND_BOOK],
  };

  const listing = (frames: proto.GatewayProductResult[]) => ({
    ids: frames.flatMap((frame) => (frame.product ? [frame.product.externalId] : [])),
    total: frames[frames.length - 1]?.total,
    filteredAfterPaging: frames[frames.length - 1]?.filteredAfterPaging,
  });

  const gameProducts = (driver: InMemoryGatewayDriver, request: proto.FetchProductsForGameRequest) =>
    lastValueFrom(driver.fetchProductsForGame(request).pipe(toArray())).then(listing);

  it('narrows by kind before it cuts the page, and counts total before the kinds', async () => {
    const driver = new InMemoryGatewayDriver({ productsByGameExternalId: { catan: products } });

    await expect(gameProducts(driver, page)).resolves.toEqual({
      ids: ['a', 'b'],
      total: 3,
      filteredAfterPaging: false,
    });
  });

  it('narrows the page already cut when its fixtures say so, and says it did', async () => {
    const driver = new InMemoryGatewayDriver({
      productsByGameExternalId: { catan: products },
      filterKindsAfterPaging: true,
    });

    await expect(gameProducts(driver, page)).resolves.toEqual({ ids: ['a'], total: 3, filteredAfterPaging: true });
    await expect(gameProducts(driver, { ...page, productKinds: [] })).resolves.toEqual({
      ids: ['dice', 'a'],
      total: 3,
      filteredAfterPaging: false,
    });
  });

  // Over gRPC a 0 `int32` arrives missing (#1572).
  it('sends none of a game’s products for a limit that arrives missing, and every search result for one', async () => {
    const driver = new InMemoryGatewayDriver({
      productsByGameExternalId: { catan: products },
      productSearchResults: products,
    });
    const unlimited = { ...page, limit: undefined } as unknown as proto.FetchProductsForGameRequest;

    await expect(gameProducts(driver, unlimited)).resolves.toEqual({
      ids: [],
      total: 3,
      filteredAfterPaging: false,
    });
    await expect(
      lastValueFrom(driver.searchProducts({ correlationId: 'x', query: 'q', productKinds: [] }).pipe(toArray())).then(
        listing,
      ),
    ).resolves.toMatchObject({ ids: ['dice', 'a', 'b'] });
  });

  it('keeps a product with no game type under excluded game types', async () => {
    const driver = new InMemoryGatewayDriver({ productSearchResults: products, filterableAxes: [GAME_TYPE_AXIS] });
    const filter: proto.SearchFilter = {
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME],
    };

    await expect(
      lastValueFrom(
        driver.searchProducts({ correlationId: 'x', query: 'q', filter, productKinds: [] }).pipe(toArray()),
      ).then(listing),
    ).resolves.toMatchObject({ ids: ['dice'], total: 1 });
  });

  it('answers a game it lists nothing for with a total of 0, even one named like an object member', async () => {
    const driver = new InMemoryGatewayDriver({ productsByGameExternalId: {} });

    await expect(gameProducts(driver, { ...page, gameExternalId: 'constructor' })).resolves.toEqual({
      ids: [],
      total: 0,
      filteredAfterPaging: false,
    });
  });

  it('throttles a search with a frame before SOURCE_DONE, and a game’s products with that frame alone', async () => {
    const driver = new InMemoryGatewayDriver({ throttledStreamRetryAfterMs: 5_000 });
    const statuses = (frames: proto.GatewayProductResult[]) => frames.map((frame) => frame.status);

    await expect(
      lastValueFrom(driver.searchProducts({ correlationId: 'x', query: 'q', productKinds: [] }).pipe(toArray())).then(
        statuses,
      ),
    ).resolves.toEqual([proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, proto.ResultStatus.RESULT_STATUS_SOURCE_DONE]);
    await expect(lastValueFrom(driver.fetchProductsForGame(page).pipe(toArray())).then(statuses)).resolves.toEqual([
      proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
    ]);
  });

  it('answers a throttled product RATE_LIMITED', async () => {
    const driver = new InMemoryGatewayDriver({ throttledExternalIds: { slow: 5_000 } });

    await expect(
      firstValueFrom(driver.fetchProduct({ correlationId: 'x', externalId: 'slow' })),
    ).resolves.toMatchObject({ status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 5_000 });
  });

  it('answers a product id named like an object member NOT_FOUND, not throttled', async () => {
    const driver = new InMemoryGatewayDriver({ throttledExternalIds: {} });

    await expect(
      firstValueFrom(driver.fetchProduct({ correlationId: 'x', externalId: 'constructor' })),
    ).resolves.toEqual({ correlationId: 'x', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND });
  });

  it('answers each operation it doesn’t declare UNIMPLEMENTED', async () => {
    const driver = new InMemoryGatewayDriver({ capabilities: [proto.Capability.CAPABILITY_FETCH] });
    const unimplemented = { code: status.UNIMPLEMENTED };

    await expect(
      firstValueFrom(driver.searchProducts({ correlationId: 'x', query: 'q', productKinds: [] })),
    ).rejects.toMatchObject(unimplemented);
    await expect(firstValueFrom(driver.fetchProductsForGame(page))).rejects.toMatchObject(unimplemented);
    await expect(firstValueFrom(driver.fetchProduct({ correlationId: 'x', externalId: 'a' }))).rejects.toMatchObject(
      unimplemented,
    );
  });
});
