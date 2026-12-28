import { BGE_VERSION } from '@bge/version';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { firstValueFrom, lastValueFrom, toArray } from 'rxjs';
import {
  STUB_BASE_GAME,
  STUB_CATEGORIES,
  STUB_EXPANSION,
  STUB_FAMILY_GAMES,
  STUB_GAMES,
  STUB_LANGUAGES,
  STUB_MECHANICS,
  STUB_PLATFORMS,
  STUB_PRODUCTS,
} from '../fixtures/catalog';
import { StubGatewayDriver } from './stub-gateway.driver';

const collect = <T>(source: Observable<T>) => lastValueFrom(source.pipe(toArray()));

const search = (query: string, options: { filter?: proto.SearchFilter; limit?: number; offset?: number } = {}) =>
  collect(new StubGatewayDriver().searchGames({ correlationId: 'search-1', query, ...options }));

const titlesOf = (frames: readonly proto.GatewaySearchResult[]) =>
  frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT).map((frame) => frame.game?.title);

describe('StubGatewayDriver', () => {
  const driver = new StubGatewayDriver();

  describe('ping', () => {
    it('identifies the stub and echoes the correlation id', async () => {
      const before = Date.now();
      const reply = await firstValueFrom(driver.ping({ correlationId: 'ping-1' }));

      expect(reply).toMatchObject({ correlationId: 'ping-1', gatewayName: 'StubGateway' });
      expect(Number(reply.timestampMs)).toBeGreaterThanOrEqual(before);
      expect(Number(reply.timestampMs)).toBeLessThanOrEqual(Date.now());
    });

    it('makes up a correlation id when the request carries none', async () => {
      expect((await firstValueFrom(driver.ping({}))).correlationId).toEqual(expect.any(String));
    });

    it('reports the product version it was built at', async () => {
      expect((await firstValueFrom(driver.ping({}))).gatewayVersion).toBe(BGE_VERSION);
    });
  });

  describe('describe', () => {
    it('declares every operation, tabletop base games and expansions, BCP 47 tags and plain text', async () => {
      expect(await firstValueFrom(driver.describe({ correlationId: 'describe-1' }))).toEqual({
        correlationId: 'describe-1',
        capabilities: [
          proto.Capability.CAPABILITY_SEARCH,
          proto.Capability.CAPABILITY_FETCH,
          proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
          proto.Capability.CAPABILITY_LIST_LANGUAGES,
          proto.Capability.CAPABILITY_LIST_PLATFORMS,
          proto.Capability.CAPABILITY_LIST_CATEGORIES,
          proto.Capability.CAPABILITY_LIST_MECHANICS,
          proto.Capability.CAPABILITY_FETCH_GAMES,
          proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
          proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
          proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
          proto.Capability.CAPABILITY_FETCH_PRODUCT,
        ],
        coverage: {
          platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
          contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME, proto.ContentType.CONTENT_TYPE_EXPANSION],
          gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME],
        },
        // Not play time, so the e2e suites cover a DataGateway a play-time search skips (#869).
        filterableAxes: [
          proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
          proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
          proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT,
        ],
        languageCodeFormats: {
          acceptedRequestFormats: [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47],
          responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
          passthroughSearchLanguage: false,
        },
        contentFormat: proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,
        // It draws from no real upstream (#925).
        upstream: proto.Upstream.UPSTREAM_UNSPECIFIED,
        fetchGamesMaxIds: 50,
      } satisfies proto.DescribeResponse);
    });

    it('covers every game it serves', async () => {
      const { coverage } = await firstValueFrom(driver.describe({}));

      for (const game of STUB_GAMES) {
        expect(coverage?.contentTypes).toContain(game.contentType);
        for (const platform of game.platforms) {
          expect(coverage?.platformTypes).toContain(platform.platformType);
        }
      }
    });

    it('makes up a correlation id when the request carries none', async () => {
      expect((await firstValueFrom(driver.describe({}))).correlationId).toEqual(expect.any(String));
    });
  });

  it('reports itself SERVING', async () => {
    expect(await firstValueFrom(driver.check({ service: '' }))).toEqual({
      status: proto.HealthCheckResponse_ServingStatus.SERVING,
    });
  });

  it('has nothing to release, however often it is disposed of', () => {
    expect(() => {
      driver.dispose();
      driver.dispose();
    }).not.toThrow();
  });

  describe('listLanguages', () => {
    it('lists its languages by BCP 47 tag', async () => {
      expect(await firstValueFrom(driver.listLanguages({ correlationId: 'languages-1' }))).toEqual({
        correlationId: 'languages-1',
        languages: STUB_LANGUAGES,
      });
    });

    it('makes up a correlation id when the request carries none', async () => {
      expect((await firstValueFrom(driver.listLanguages({}))).correlationId).toEqual(expect.any(String));
    });
  });

  // The stub serves every list, so each list job runs in the e2e suites (#718).
  describe('the vocabulary lists (#718)', () => {
    it('lists its platforms, categories and mechanics', async () => {
      await expect(lastValueFrom(driver.listPlatforms({ correlationId: 'platforms-1' }))).resolves.toEqual({
        correlationId: 'platforms-1',
        platforms: STUB_PLATFORMS,
      });
      await expect(lastValueFrom(driver.listCategories({ correlationId: 'categories-1' }))).resolves.toEqual({
        correlationId: 'categories-1',
        categories: STUB_CATEGORIES,
      });
      await expect(lastValueFrom(driver.listMechanics({ correlationId: 'mechanics-1' }))).resolves.toEqual({
        correlationId: 'mechanics-1',
        mechanics: STUB_MECHANICS,
      });
    });

    it('lists every platform, category and mechanic its games carry', () => {
      for (const game of STUB_GAMES) {
        expect(STUB_PLATFORMS).toEqual(expect.arrayContaining(game.platforms));
        expect(STUB_CATEGORIES).toEqual(expect.arrayContaining(game.categories));
        expect(STUB_MECHANICS).toEqual(expect.arrayContaining(game.mechanics));
      }
    });
  });

  describe('searchGames', () => {
    it('streams each game whose title contains the query, ignoring case, then SOURCE_DONE', async () => {
      const frames = await search('ISLAND');

      expect(titlesOf(frames)).toEqual([STUB_BASE_GAME.title, STUB_EXPANSION.title]);
      expect(frames.at(-1)).toEqual({
        correlationId: 'search-1',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      });
      expect(frames.every((frame) => frame.correlationId === 'search-1')).toBe(true);
    });

    it('answers a search that matches nothing with SOURCE_DONE alone', async () => {
      await expect(search('no such game')).resolves.toEqual([
        { correlationId: 'search-1', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
    });

    it('narrows the matches to the content types its filter names, before paging', async () => {
      const expansions = {
        platformTypes: [],
        contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
        gameTypes: [],
        excludedGameTypes: [],
      };

      await expect(search('island', { filter: expansions }).then(titlesOf)).resolves.toEqual([STUB_EXPANSION.title]);
      await expect(search('island', { filter: expansions, limit: 1 }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
    });

    // So the e2e suites cover a DataGateway the server sends a range to (#719).
    it('narrows its fixtures by publish year, both bounds inclusive, before paging', async () => {
      const byYear = (publishYear: proto.IntRange) => ({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        publishYear,
      });

      await expect(search('island', { filter: byYear({ min: 2021 }) }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byYear({ min: 2020, max: 2020 }) }).then(titlesOf)).resolves.toEqual([
        STUB_BASE_GAME.title,
      ]);
      await expect(search('island', { filter: byYear({ min: 2021 }), limit: 1 }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byYear({ max: 1999 }) }).then(titlesOf)).resolves.toEqual([]);
    });

    // A bound alone is one count, so a minimum of 5 means "supports 5" (#869).
    it('narrows its fixtures to the games that support every player count in the range, before paging', async () => {
      const byCount = (playerCount: proto.IntRange) => ({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        playerCount,
      });

      await expect(search('island', { filter: byCount({ min: 5 }) }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byCount({ max: 5 }) }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byCount({ min: 2, max: 4 }) }).then(titlesOf)).resolves.toEqual([
        STUB_BASE_GAME.title,
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byCount({ min: 5 }), limit: 1 }).then(titlesOf)).resolves.toEqual([
        STUB_EXPANSION.title,
      ]);
      await expect(search('island', { filter: byCount({ min: 1 }) }).then(titlesOf)).resolves.toEqual([]);
    });

    // It doesn't declare play time, so the server checks the play times its results carry (#869).
    it('ignores a play-time range, which it doesn’t narrow by', async () => {
      const short = {
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        playTime: { max: 10 },
      };

      await expect(search('island', { filter: short }).then(titlesOf)).resolves.toEqual([
        STUB_BASE_GAME.title,
        STUB_EXPANSION.title,
      ]);
    });

    it('ignores platform types, which it doesn’t narrow by', async () => {
      const pc = {
        platformTypes: [proto.PlatformType.PLATFORM_TYPE_PC],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
      };

      await expect(search('island', { filter: pc }).then(titlesOf)).resolves.toEqual([
        STUB_BASE_GAME.title,
        STUB_EXPANSION.title,
      ]);
    });

    it('pages the matches by offset and limit', async () => {
      await expect(search('island', { offset: 1, limit: 1 }).then(titlesOf)).resolves.toEqual([STUB_EXPANSION.title]);
      await expect(search('island', { limit: 1 }).then(titlesOf)).resolves.toEqual([STUB_BASE_GAME.title]);
    });

    it('describes a match as its fetched game does', async () => {
      const [first] = await search(STUB_BASE_GAME.title);

      expect(first.game).toMatchObject({
        externalId: STUB_BASE_GAME.externalId,
        title: STUB_BASE_GAME.title,
        contentType: STUB_BASE_GAME.contentType,
        yearPublished: STUB_BASE_GAME.yearPublished,
        minPlayers: STUB_BASE_GAME.minPlayers,
        maxPlayers: STUB_BASE_GAME.maxPlayers,
        minPlaytime: STUB_BASE_GAME.minPlaytime,
        maxPlaytime: STUB_BASE_GAME.maxPlaytime,
        availablePlatforms: STUB_BASE_GAME.platforms,
      });
    });
  });

  describe('fetchGame', () => {
    it('returns the game the external id names', async () => {
      await expect(
        lastValueFrom(driver.fetchGame({ correlationId: 'fetch-1', externalId: STUB_BASE_GAME.externalId })),
      ).resolves.toEqual({
        correlationId: 'fetch-1',
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: STUB_BASE_GAME,
      });
    });

    it('answers an external id it does not know NOT_FOUND, as the real gateways do (#970)', async () => {
      await expect(
        lastValueFrom(driver.fetchGame({ correlationId: 'fetch-2', externalId: 'stub-0' })),
      ).resolves.toEqual({
        correlationId: 'fetch-2',
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        message: "No game found for externalId 'stub-0'",
      });
    });
  });

  describe('fetchGames', () => {
    it('answers each external id once, a known one with its game and an unknown one NOT_FOUND (#925, #970)', async () => {
      await expect(
        collect(
          driver.fetchGames({
            correlationId: 'fetch-games-1',
            externalIds: [STUB_BASE_GAME.externalId, 'stub-0', STUB_EXPANSION.externalId, STUB_BASE_GAME.externalId],
          }),
        ),
      ).resolves.toEqual([
        {
          correlationId: 'fetch-games-1',
          externalId: STUB_BASE_GAME.externalId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: STUB_BASE_GAME,
        },
        {
          correlationId: 'fetch-games-1',
          externalId: 'stub-0',
          status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
          message: "No game found for externalId 'stub-0'",
        },
        {
          correlationId: 'fetch-games-1',
          externalId: STUB_EXPANSION.externalId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: STUB_EXPANSION,
        },
      ]);
    });

    it('refuses more than 50 external ids with INVALID_ARGUMENT (#925)', async () => {
      const externalIds = Array.from({ length: 51 }, (_, index) => `stub-${index}`);

      await expect(collect(driver.fetchGames({ correlationId: 'fetch-games-2', externalIds }))).rejects.toMatchObject({
        code: 3,
      });
    });
  });

  // It draws from no real upstream, so it has no upstream accounts to find (#1226).
  describe('findUpstreamAccount', () => {
    it('answers UNIMPLEMENTED', async () => {
      await expect(
        firstValueFrom(driver.findUpstreamAccount({ correlationId: 'find-account-1', username: 'ada' })),
      ).rejects.toMatchObject({ code: 12, message: 'FindUpstreamAccount is not served by this DataGateway' });
    });
  });

  describe('fetchExpansions', () => {
    it("streams the base game's expansions, then SOURCE_DONE", async () => {
      const frames = await collect(
        driver.fetchExpansions({ correlationId: 'expansions-1', baseExternalId: STUB_BASE_GAME.externalId }),
      );

      expect(titlesOf(frames)).toEqual([STUB_EXPANSION.title]);
      expect(frames[0].game?.baseGameExternalIds).toEqual([STUB_BASE_GAME.externalId]);
      expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('answers a game with no expansions with SOURCE_DONE alone', async () => {
      await expect(
        collect(driver.fetchExpansions({ correlationId: 'expansions-2', baseExternalId: STUB_EXPANSION.externalId })),
      ).resolves.toEqual([{ correlationId: 'expansions-2', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE }]);
    });
  });

  describe('fetchFamilyGames (#1450)', () => {
    const page = (limit: number, offset: number, familyExternalId = 'stub-family-1') =>
      collect(driver.fetchFamilyGames({ correlationId: 'family-1', familyExternalId, limit, offset }));

    it("streams the family's page, then SOURCE_DONE with the number of games in the family", async () => {
      const frames = await page(1, 1);

      expect(titlesOf(frames)).toEqual([STUB_FAMILY_GAMES['stub-family-1'][1].title]);
      expect(frames.at(-1)).toEqual({
        correlationId: 'family-1',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: STUB_FAMILY_GAMES['stub-family-1'].length,
      });
    });

    it('answers an offset past the end SOURCE_DONE alone, with the total', async () => {
      await expect(page(20, 50)).resolves.toEqual([
        {
          correlationId: 'family-1',
          status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
          total: STUB_FAMILY_GAMES['stub-family-1'].length,
        },
      ]);
    });

    it('answers a family it has no list for SOURCE_DONE with a total of 0', async () => {
      await expect(page(20, 0, 'stub-family-none')).resolves.toEqual([
        { correlationId: 'family-1', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
      ]);
    });

    // The id comes from a request, so a prototype member's name is a family it
    // has no list for, not a function to slice (#1450).
    it.each(['constructor', 'toString', '__proto__'])(
      'answers %s as a family it has no list for',
      async (familyExternalId) => {
        await expect(page(20, 0, familyExternalId)).resolves.toEqual([
          { correlationId: 'family-1', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
        ]);
      },
    );
  });

  describe('products (#1572)', () => {
    const [book, accessory, notebook] = STUB_PRODUCTS;
    const titles = (frames: readonly proto.GatewayProductResult[]) =>
      frames.flatMap((frame) => (frame.product ? [frame.product.title] : []));
    const searchProducts = (
      query: string,
      options: { filter?: proto.SearchFilter; limit?: number; productKinds?: proto.ProductKind[] } = {},
    ) =>
      collect(
        new StubGatewayDriver().searchProducts({ correlationId: 'products-1', query, productKinds: [], ...options }),
      );
    const gameProducts = (limit: number, offset: number, gameExternalId = STUB_BASE_GAME.externalId) =>
      collect(
        new StubGatewayDriver().fetchProductsForGame({
          correlationId: 'products-2',
          gameExternalId,
          limit,
          offset,
          productKinds: [],
        }),
      );

    it('has a book that plays a game with one version, an accessory that supports it and a product with no links', () => {
      expect(book).toMatchObject({
        kind: proto.ProductKind.PRODUCT_KIND_BOOK,
        gameLinks: [{ gameExternalId: STUB_BASE_GAME.externalId, role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS }],
      });
      expect(book.versions).toHaveLength(1);
      expect(accessory).toMatchObject({
        kind: proto.ProductKind.PRODUCT_KIND_ACCESSORY,
        gameLinks: [
          { gameExternalId: STUB_BASE_GAME.externalId, role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS },
        ],
      });
      expect(notebook.gameLinks).toEqual([]);
    });

    it('searches products by title, ignoring case, narrowed by kind, with a total counted before the kinds', async () => {
      await expect(searchProducts('STUB').then(titles)).resolves.toEqual(STUB_PRODUCTS.map((product) => product.title));

      const frames = await searchProducts('stub', { productKinds: [proto.ProductKind.PRODUCT_KIND_ACCESSORY] });

      expect(titles(frames)).toEqual([accessory.title]);
      expect(frames.at(-1)).toEqual({
        correlationId: 'products-1',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: STUB_PRODUCTS.length,
        filteredAfterPaging: false,
      });
    });

    it('narrows its products by publish year, and by nothing else products ignore', async () => {
      const filter = {
        platformTypes: [],
        contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
        gameTypes: [],
        excludedGameTypes: [],
        playerCount: { min: 99 },
        publishYear: { min: 2021 },
      };

      await expect(searchProducts('stub', { filter }).then(titles)).resolves.toEqual([accessory.title]);
    });

    it("pages a game's products, those that link to it", async () => {
      await expect(gameProducts(1, 1).then(titles)).resolves.toEqual([accessory.title]);
      await expect(gameProducts(20, 0, 'constructor').then(titles)).resolves.toEqual([]);
      expect((await gameProducts(20, 50)).at(-1)).toMatchObject({ total: 2 });
    });

    // Over gRPC a 0 `int32` arrives missing (#1572).
    it('sends none of a game’s products for a limit that arrives missing', async () => {
      const request = { correlationId: 'products-2', gameExternalId: STUB_BASE_GAME.externalId, productKinds: [] };

      const frames = await collect(
        new StubGatewayDriver().fetchProductsForGame(request as unknown as proto.FetchProductsForGameRequest),
      );

      expect(titles(frames)).toEqual([]);
      expect(frames.at(-1)).toMatchObject({ total: 2 });
    });

    it('fetches a product with its versions, and answers a version’s id NOT_FOUND', async () => {
      const fetch = (externalId: string) =>
        firstValueFrom(driver.fetchProduct({ correlationId: 'product-1', externalId }));

      await expect(fetch(book.externalId)).resolves.toEqual({
        correlationId: 'product-1',
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        product: book,
      });
      await expect(fetch(book.versions[0].externalId)).resolves.toMatchObject({
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      });
    });
  });
});
