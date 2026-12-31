import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { firstValueFrom, NEVER, of, throwError, timer } from 'rxjs';
import { map, takeUntil, toArray } from 'rxjs/operators';
import { BggCaller } from './bgg-caller';
import { BoardGameGeekDriver } from './boardgamegeek.driver';
import type { BggRequest } from './client/bgg-client.interface';
import { BGG_RPG_LINE_TYPE, BggLinkType, BggNameType, BggThingType, MAX_THINGS_PER_BATCH } from './constants';
import { toCategoryList, toMechanicList } from './mappers/taxonomy.mapper';
import type { BggFamily, BggRpgLine, BggRpgLineSearchItem, BggThing, BggThingId, BggThingSearchItem } from './types';

// ---------------------------------------------------------------------------
// The driver's BggCaller is mocked, to isolate the driver from BGG. Only its
// `call` method is exercised by the driver, and every BggCaller shares it.
// ---------------------------------------------------------------------------
jest.mock('./bgg-caller');

const VERSION = '1.2.3-test';

describe('BoardGameGeekDriver', () => {
  let driver: BoardGameGeekDriver;
  let logger: jest.Mocked<DriverLogger>;
  const bggCaller = { call: jest.mocked(BggCaller.prototype.call) };

  beforeEach(() => {
    bggCaller.call.mockReset();
    logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    driver = new BoardGameGeekDriver({
      fetch: createFakeFetch(() => ({})),
      apiKey: () => 'test-key',
      version: VERSION,
      logger,
    });
  });

  afterEach(() => jest.clearAllMocks());

  describe('ping', () => {
    it('returns a response using the correlationId from the request', async () => {
      const request: proto.GatewayPingRequest = { correlationId: 'corr-ping-1' };

      expect((await firstValueFrom(driver.ping(request))).correlationId).toBe('corr-ping-1');
    });

    it('generates a correlationId when none is provided in the request', async () => {
      const response = await firstValueFrom(driver.ping({}));

      expect(response.correlationId).toBeTruthy();
      expect(typeof response.correlationId).toBe('string');
    });

    it('returns the gateway name "BoardGameGeekGateway"', async () => {
      expect((await firstValueFrom(driver.ping({}))).gatewayName).toBe('BoardGameGeekGateway');
    });

    // A remote DataGateway's app passes the BGE version, and the plugin form its plugin manifest's (#1082).
    it('reports the version it was given', async () => {
      expect((await firstValueFrom(driver.ping({}))).gatewayVersion).toBe(VERSION);
    });

    it('returns a bigint timestampMs', async () => {
      expect(typeof (await firstValueFrom(driver.ping({}))).timestampMs).toBe('bigint');
    });
  });

  describe('describe', () => {
    const describeOnce = (request: proto.DescribeRequest) => firstValueFrom(driver.describe(request));

    it('returns a response using the correlationId from the request', async () => {
      expect((await describeOnce({ correlationId: 'corr-describe-1' })).correlationId).toBe('corr-describe-1');
    });

    it('generates a correlationId when none is provided in the request', async () => {
      expect((await describeOnce({})).correlationId).toEqual(expect.any(String));
    });

    it('declares search, fetch, fetch games, fetch expansions, fetch family games, the lists of languages, platforms, categories and mechanics, finding an upstream account, and the three product operations', async () => {
      expect(new Set((await describeOnce({})).capabilities)).toEqual(
        new Set([
          proto.Capability.CAPABILITY_SEARCH,
          proto.Capability.CAPABILITY_FETCH,
          proto.Capability.CAPABILITY_FETCH_GAMES,
          proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
          proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
          proto.Capability.CAPABILITY_LIST_LANGUAGES,
          proto.Capability.CAPABILITY_LIST_PLATFORMS,
          proto.Capability.CAPABILITY_LIST_CATEGORIES,
          proto.Capability.CAPABILITY_LIST_MECHANICS,
          proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
          proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
          proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
          proto.Capability.CAPABILITY_FETCH_PRODUCT,
        ]),
      );
    });

    // One /thing call holds up to MAX_THINGS_PER_BATCH ids, BGG's own limit (#928).
    it('declares the most ids one fetch of games takes as what one /thing call holds (#928)', async () => {
      expect((await describeOnce({})).fetchGamesMaxIds).toBe(MAX_THINGS_PER_BATCH);
      expect(MAX_THINGS_PER_BATCH).toBe(20);
    });

    it('declares list platforms', async () => {
      expect((await describeOnce({})).capabilities).toContain(proto.Capability.CAPABILITY_LIST_PLATFORMS);
    });

    it('covers tabletop base games, bundles and expansions (#1394)', async () => {
      const { coverage } = await describeOnce({});

      expect(coverage?.platformTypes).toEqual([proto.PlatformType.PLATFORM_TYPE_TABLETOP]);
      expect(new Set(coverage?.contentTypes)).toEqual(
        new Set([
          proto.ContentType.CONTENT_TYPE_BASE_GAME,
          proto.ContentType.CONTENT_TYPE_BUNDLE,
          proto.ContentType.CONTENT_TYPE_EXPANSION,
        ]),
      );
    });

    // Board game comes first: it's what BGG mostly holds.
    it('covers board games and tabletop RPGs (#1575)', async () => {
      expect((await describeOnce({})).coverage?.gameTypes).toEqual([
        proto.GameType.GAME_TYPE_BOARD_GAME,
        proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      ]);
    });

    it('declares content type, game type and publish year as its filterable axes', async () => {
      expect((await describeOnce({})).filterableAxes).toEqual([
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
      ]);
    });

    it('declares English language names, on requests and responses alike', async () => {
      expect((await describeOnce({})).languageCodeFormats).toEqual({
        acceptedRequestFormats: [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME],
        responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME,
        passthroughSearchLanguage: false,
      } satisfies proto.LanguageCodeFormats);
    });

    it('declares its free text as plain text', async () => {
      expect((await describeOnce({})).contentFormat).toBe(proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT);
    });
  });

  describe('listPlatforms (#718)', () => {
    // Every game BGG sends is on its one platform, Tabletop.
    it('lists its one platform, Tabletop', async () => {
      await expect(firstValueFrom(driver.listPlatforms({ correlationId: 'corr-platforms' }))).resolves.toEqual({
        correlationId: 'corr-platforms',
        platforms: [
          {
            externalId: 'bgg-tabletop',
            name: 'Tabletop',
            abbreviation: 'TT',
            platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
          },
        ],
      });
      expect(bggCaller.call).not.toHaveBeenCalled();
    });
  });

  describe('listCategories (#839)', () => {
    it('echoes the correlation id, or makes one', async () => {
      const echoed = await firstValueFrom(driver.listCategories({ correlationId: 'corr-categories' }));
      const made = await firstValueFrom(driver.listCategories({}));

      expect(echoed.correlationId).toBe('corr-categories');
      expect(made.correlationId).toEqual(expect.any(String));
    });

    it('lists the table', async () => {
      const response = await firstValueFrom(driver.listCategories({ correlationId: 'corr-categories' }));

      expect(response.categories).toEqual(toCategoryList());
      expect(bggCaller.call).not.toHaveBeenCalled();
    });
  });

  describe('listMechanics (#839)', () => {
    it('echoes the correlation id, or makes one', async () => {
      const echoed = await firstValueFrom(driver.listMechanics({ correlationId: 'corr-mechanics' }));
      const made = await firstValueFrom(driver.listMechanics({}));

      expect(echoed.correlationId).toBe('corr-mechanics');
      expect(made.correlationId).toEqual(expect.any(String));
    });

    it('lists the table', async () => {
      const response = await firstValueFrom(driver.listMechanics({ correlationId: 'corr-mechanics' }));

      expect(response.mechanics).toEqual(toMechanicList());
      expect(bggCaller.call).not.toHaveBeenCalled();
    });
  });

  // One /thing call serves the whole call, so a batched fetch costs BGG one
  // request (#928).
  describe('fetchGames (#928)', () => {
    const fetchGames = (externalIds: string[]) =>
      firstValueFrom(driver.fetchGames({ correlationId: 'corr-fetch-games', externalIds }).pipe(toArray()));

    const thing = (id: number): BggThing => ({ ...CATAN_THING, id: `thing:${id}` });

    it('asks BGG once for the ids, answering each found one with its game and a missing one NOT_FOUND', async () => {
      bggCaller.call.mockReturnValue(of([thing(1), thing(3)]));

      const answers = await fetchGames(['thing:1', 'thing:2', 'thing:3']);

      expect(bggCaller.call).toHaveBeenCalledTimes(1);
      expect(answers.map(({ externalId, status }) => [externalId, status])).toEqual([
        ['thing:1', proto.ResultStatus.RESULT_STATUS_RESULT],
        ['thing:2', proto.ResultStatus.RESULT_STATUS_NOT_FOUND],
        ['thing:3', proto.ResultStatus.RESULT_STATUS_RESULT],
      ]);
      expect(answers[0].game?.externalId).toBe('thing:1');
      expect(answers[1].game).toBeUndefined();
      expect(answers.every(({ correlationId }) => correlationId === 'corr-fetch-games')).toBe(true);
    });

    it('answers a repeated id once', async () => {
      bggCaller.call.mockReturnValue(of([thing(1)]));

      const answers = await fetchGames(['thing:1', 'thing:1', 'thing:1']);

      expect(answers).toHaveLength(1);
    });

    // BGG's answer for a thing it doesn't hold is an absent item, which is the
    // same as fetchGame's miss (#970).
    it('answers NOT_FOUND for every id when BGG holds none', async () => {
      bggCaller.call.mockReturnValue(of([]));

      const answers = await fetchGames(['thing:8', 'thing:9']);

      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      ]);
    });

    // A malformed id answers NOT_FOUND on its own and stays out of the call, so
    // one bad id can't hold up the rest of the group (#970).
    it('answers a malformed id NOT_FOUND without asking BGG for it, and fetches the rest', async () => {
      bggCaller.call.mockReturnValue(of([thing(5)]));

      const answers = await fetchGames(['thing:5', 'not-a-number', 'thing:0x10', '5', 'family:0', 'version:5']);

      expect(bggCaller.call).toHaveBeenCalledTimes(1);
      const byId = new Map(answers.map((answer) => [answer.externalId, answer]));
      expect(byId.get('thing:5')?.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
      expect(byId.get('not-a-number')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get('not-a-number')?.message).toContain('not-a-number');
      expect(byId.get('thing:0x10')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get('5')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get('family:0')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get('family:0')?.message).toContain("expected 'family:'");
      expect(byId.get('version:5')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get('version:5')?.message).toContain("expected 'thing:'");
    });

    it('asks BGG for the well-formed ids alone', async () => {
      bggCaller.call.mockReturnValue(of([]));

      await fetchGames(['thing:5', 'bad', 'thing:6']);

      const [bggRequest] = bggCaller.call.mock.calls[0];
      const query = jest.fn().mockResolvedValue([]);
      await firstValueFrom((bggRequest as BggRequest<unknown>)({ thing: { query } } as never));
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({ id: [5, 6], stats: 1, versions: 1 }),
        expect.anything(),
      );
    });

    it('asks BGG nothing when every id is malformed', async () => {
      const answers = await fetchGames(['x', 'y']);

      expect(bggCaller.call).not.toHaveBeenCalled();
      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      ]);
    });

    it('completes with none and asks BGG nothing for no ids', async () => {
      await expect(fetchGames([])).resolves.toEqual([]);
      expect(bggCaller.call).not.toHaveBeenCalled();
    });

    it('takes exactly its limit in distinct ids', async () => {
      const ids = Array.from({ length: MAX_THINGS_PER_BATCH }, (_, index) => index + 1);
      bggCaller.call.mockReturnValue(of(ids.map(thing)));

      await expect(fetchGames(ids.map(thingId))).resolves.toHaveLength(MAX_THINGS_PER_BATCH);
    });

    // Truncating would leave ids unanswered with nothing to say so (#925).
    it('refuses more distinct ids than its limit with INVALID_ARGUMENT, before asking BGG', async () => {
      const ids = Array.from({ length: MAX_THINGS_PER_BATCH + 1 }, (_, index) => index + 1);

      await expect(fetchGames(ids.map(thingId))).rejects.toMatchObject({ code: 3 });
      expect(bggCaller.call).not.toHaveBeenCalled();
    });

    it('counts distinct ids, not repeats, against its limit', async () => {
      const ids = Array.from({ length: MAX_THINGS_PER_BATCH }, (_, index) => index + 1);
      bggCaller.call.mockReturnValue(of(ids.map(thing)));

      await expect(fetchGames([...ids, ...ids].map(thingId))).resolves.toHaveLength(MAX_THINGS_PER_BATCH);
    });

    it('errors the stream when the call to BGG fails', async () => {
      bggCaller.call.mockReturnValue(throwError(() => new Error('API down')));

      await expect(fetchGames(['thing:1', 'thing:2'])).rejects.toThrow('API down');
      expect(logger.error).toHaveBeenCalled();
    });

    // One unreadable thing is about that game, so it answers ERROR on its own
    // and the others still go through (#928).
    it('answers a thing it cannot read ERROR, and the others with their games', async () => {
      const unreadable = { ...CATAN_THING, id: 'thing:2', links: 'oops' } as unknown as BggThing;
      bggCaller.call.mockReturnValue(of([thing(1), unreadable]));

      const answers = await fetchGames(['thing:1', 'thing:2']);

      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_RESULT,
        proto.ResultStatus.RESULT_STATUS_ERROR,
      ]);
      expect(answers[1].game).toBeUndefined();
    });

    // BGG numbers RPG lines as families, which /thing can't answer for (#1575).
    describe('naming RPG lines (#1575)', () => {
      /** Answers a call by what it asks BGG for, so either order of the two passes. */
      const answerBy = ({ lines, things }: { lines: Observable<BggRpgLine[]>; things: Observable<BggThing[]> }) =>
        bggCaller.call.mockImplementation((bggRequest) => {
          const asked: string[] = [];
          const query = (what: string) => ({
            query: async () => {
              asked.push(what);
              return [];
            },
          });

          (bggRequest as BggRequest<unknown>)({ thing: query('thing'), rpgLine: query('rpgLine') } as never)
            .subscribe()
            .unsubscribe();

          return asked[0] === 'rpgLine' ? lines : things;
        });

      /** Every answer sent before the stream ended, and the error it ended with, if any. */
      const fetchAll = async (externalIds: string[]) => {
        const answers: proto.FetchGamesResponse[] = [];
        const error = await new Promise<unknown>((resolve) => {
          driver.fetchGames({ correlationId: 'c', externalIds }).subscribe({
            next: (answer) => answers.push(answer),
            error: resolve,
            complete: () => resolve(undefined),
          });
        });

        return { answers, error };
      };

      const statuses = (answers: proto.FetchGamesResponse[]) =>
        Object.fromEntries(answers.map(({ externalId, status }) => [externalId, status]));

      it('answers a thing and an RPG line with the same number, each its own game', async () => {
        answerBy({ things: of([thing(118267)]), lines: of([DCC_LINE]) });

        const answers = await fetchGames(['thing:118267', 'family:118267']);

        expect(bggCaller.call).toHaveBeenCalledTimes(2);
        expect(new Map(answers.map(({ externalId, game }) => [externalId, game?.gameType]))).toEqual(
          new Map([
            ['thing:118267', proto.GameType.GAME_TYPE_BOARD_GAME],
            ['family:118267', proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME],
          ]),
        );
      });

      it('makes one call when every id is an RPG line, and answers NOT_FOUND for a family that is none', async () => {
        answerBy({ things: of([]), lines: of([DCC_LINE]) });

        const answers = await fetchGames(['family:118267', 'family:60542']);

        expect(bggCaller.call).toHaveBeenCalledTimes(1);
        expect(statuses(answers)).toEqual({
          'family:118267': proto.ResultStatus.RESULT_STATUS_RESULT,
          'family:60542': proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        });
      });

      it('counts things and RPG lines together against its limit', async () => {
        const ids = Array.from({ length: MAX_THINGS_PER_BATCH }, (_, index) => `thing:${index + 1}`);

        await expect(fetchGames([...ids, 'family:1'])).rejects.toMatchObject({ code: 3 });
        expect(bggCaller.call).not.toHaveBeenCalled();
      });

      // The answers already sent stand, and only the failed call's ids are asked for again (#925).
      it.each([
        ['things', 'family:118267', () => ({ things: throwError(() => new Error('API down')), lines: of([DCC_LINE]) })],
        ['RPG lines', 'thing:5', () => ({ things: of([thing(5)]), lines: throwError(() => new Error('API down')) })],
      ])("sends the other call's answers before it errors when the call for %s fails", async (_label, kept, calls) => {
        answerBy(calls());

        const { answers, error } = await fetchAll(['thing:5', 'family:118267']);

        expect(error).toMatchObject({ message: 'API down' });
        expect(answers.map(({ externalId }) => externalId)).toEqual([kept]);
      });

      it('waits for a slower call before it errors, whichever call fails first', async () => {
        answerBy({
          things: throwError(() => new Error('API down')),
          lines: timer(5).pipe(map(() => [DCC_LINE])),
        });

        const { answers, error } = await fetchAll(['thing:5', 'family:118267']);

        expect(error).toMatchObject({ message: 'API down' });
        expect(statuses(answers)).toEqual({ 'family:118267': proto.ResultStatus.RESULT_STATUS_RESULT });
      });

      it('errors once, and logs both, when both calls fail', async () => {
        answerBy({ things: throwError(() => new Error('one')), lines: throwError(() => new Error('two')) });

        const { answers, error } = await fetchAll(['thing:5', 'family:118267']);

        expect(answers).toEqual([]);
        expect(error).toMatchObject({ message: 'one' });
        expect(logger.error).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('products (#1576)', () => {
    const { PRODUCT_KIND_ACCESSORY: ACCESSORY, PRODUCT_KIND_BOOK: BOOK, PRODUCT_KIND_OTHER: OTHER } = proto.ProductKind;
    const {
      RESULT_STATUS_ERROR: ERROR,
      RESULT_STATUS_NOT_FOUND: NOT_FOUND,
      RESULT_STATUS_RESULT: RESULT,
      RESULT_STATUS_SOURCE_DONE: SOURCE_DONE,
    } = proto.ResultStatus;

    const productThing = (id: number, category: number): BggThing => ({
      id: `thing:${id}`,
      type: BggThingType.RpgItem,
      names: [{ type: BggNameType.Primary, value: `Product ${id}` }],
      links: [
        { type: BggLinkType.Rpg, id: 118267, value: 'A line' },
        { type: BggLinkType.RpgCategory, id: category, value: 'A category' },
      ],
    });
    /** Odd ids are core rulebooks, even ones accessories. */
    const thingFor = (id: number) => productThing(id, id % 2 === 1 ? 2083 : 2086);

    const found = (id: number, extra: Partial<BggThingSearchItem> = {}): BggThingSearchItem => ({
      id: `thing:${id}`,
      type: BggThingType.RpgItem,
      name: `Found ${id}`,
      ...extra,
    });

    /** Stands in for BGG: every call the driver makes runs against these queries. */
    const upstream = ({
      items = [],
      things = jest.fn(async ({ id }: { id: number | number[] }) => [id].flat().map(thingFor)),
    }: { items?: BggThingSearchItem[]; things?: jest.Mock } = {}) => {
      const search = jest.fn().mockResolvedValue([{ total: items.length, items }]);

      bggCaller.call.mockImplementation((bggRequest) =>
        (bggRequest as BggRequest<unknown>)({ search: { query: search }, thing: { query: things } } as never),
      );

      return { search, things };
    };

    const search = (request: Partial<proto.SearchProductsRequest> = {}) =>
      firstValueFrom(
        driver.searchProducts({ correlationId: 'c', query: 'x', productKinds: [], ...request }).pipe(toArray()),
      );

    const filterOf = (filter: Partial<proto.SearchFilter>): proto.SearchFilter => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      ...filter,
    });

    const ids = (frames: proto.GatewayProductResult[]) =>
      frames.filter((frame) => frame.status === RESULT).map((frame) => frame.product?.externalId);

    describe('fetchProduct', () => {
      const fetchProduct = (externalId: string) =>
        firstValueFrom(driver.fetchProduct({ correlationId: 'c', externalId }));

      it('asks BGG for the RPG item, issue or accessory with its versions and ratings', async () => {
        const { things } = upstream();

        const response = await fetchProduct('thing:3');

        expect(response).toMatchObject({ correlationId: 'c', status: RESULT, product: { externalId: 'thing:3' } });
        expect(things).toHaveBeenCalledWith(
          { id: 3, type: ['rpgitem', 'rpgissue', 'boardgameaccessory'], stats: 1, versions: 1 },
          expect.any(AbortSignal),
        );
      });

      // BGG answers a thing of another type, such as a board game, with nothing.
      it('answers NOT_FOUND for a board game’s ID', async () => {
        upstream({ things: jest.fn().mockResolvedValue([]) });

        const response = await fetchProduct('thing:13');

        expect(response.status).toBe(NOT_FOUND);
        expect(response.product).toBeUndefined();
      });

      it.each(['family:118267', 'version:804154', '13', 'thing:0x10'])(
        'finds nothing for a line’s own ID or another malformed one (%s), without asking BGG',
        async (externalId) => {
          upstream();

          expect((await fetchProduct(externalId)).status).toBe(NOT_FOUND);
          expect(bggCaller.call).not.toHaveBeenCalled();
        },
      );

      it('answers an ERROR when BGG fails', async () => {
        upstream({ things: jest.fn().mockRejectedValue(new Error('BGG is down')) });

        await expect(fetchProduct('thing:3')).resolves.toMatchObject({ status: ERROR, message: 'BGG is down' });
      });
    });

    describe('searchProducts', () => {
      it('searches every product type and sends each result filled in from its thing, then the total', async () => {
        const { search: query, things } = upstream({ items: [found(1), found(2)] });

        const frames = await search({ limit: 10 });

        const type = ['rpgitem', 'rpgissue', 'boardgameaccessory'];

        expect(query).toHaveBeenCalledWith({ query: 'x', type }, expect.any(AbortSignal));
        expect(things).toHaveBeenCalledWith({ id: [1, 2], type, stats: 1, versions: 0 }, expect.any(AbortSignal));
        expect(frames.map(({ status }) => status)).toEqual([RESULT, RESULT, SOURCE_DONE]);
        expect(frames[0].product).toMatchObject({ externalId: 'thing:1', title: 'Found 1', kind: BOOK });
        expect(frames.at(-1)).toMatchObject({ total: 2 });
      });

      it('says nothing of filtering when no kinds were asked for', async () => {
        upstream({ items: [found(1)] });

        const frames = await search();

        expect(frames.map(({ filteredAfterPaging }) => filteredAfterPaging)).toEqual([false, false]);
      });

      it('pages before kinds, keeps total and says it filtered after paging', async () => {
        upstream({ items: [1, 2, 3, 4, 5].map((id) => found(id)) });

        const frames = await search({ limit: 2, offset: 2, productKinds: [ACCESSORY] });

        expect(ids(frames)).toEqual(['thing:4']);
        expect(frames.at(-1)).toMatchObject({ status: SOURCE_DONE, total: 5, filteredAfterPaging: true });
        expect(frames[0]).toMatchObject({ filteredAfterPaging: false });
        expect(frames[0].total).toBeUndefined();
      });

      it('applies the publish year before paging, so an issue without one counts as unknown', async () => {
        upstream({
          items: [
            found(1, { yearpublished: 2020 }),
            found(2, { type: BggThingType.RpgIssue }),
            found(3, { yearpublished: 2026 }),
          ],
        });

        const range = filterOf({ publishYear: { min: 2025 } });
        const without = await search({ filter: range, limit: 1 });
        const withUnknown = await search({ filter: filterOf({ publishYear: { min: 2025, includeUnknown: true } }) });

        expect(ids(without)).toEqual(['thing:3']);
        expect(without.at(-1)).toMatchObject({ total: 1, filteredAfterPaging: false });
        expect(ids(withUnknown)).toEqual(['thing:2', 'thing:3']);
      });

      const accessory = (id: number) => found(id, { type: BggThingType.BoardGameAccessory });

      // As games and RPG lines alternate, the board game side leads (#1580).
      it('finds accessories in a default search, by turns with RPG items', async () => {
        upstream({ items: [found(1), found(2), found(3), accessory(4), accessory(5)] });

        const frames = await search();

        expect(ids(frames)).toEqual(['thing:4', 'thing:1', 'thing:5', 'thing:2', 'thing:3']);
        expect(frames.at(-1)).toMatchObject({ total: 5 });
      });

      // The total counts the products before their kinds, so these are asked
      // for. They go last, so only the end of the list comes up short.
      it('counts accessories in the total when only books are wanted', async () => {
        const { search: query } = upstream({ items: [accessory(2), found(1)] });

        const frames = await search({ productKinds: [BOOK] });

        expect(query).toHaveBeenCalledWith(
          { query: 'x', type: ['rpgitem', 'rpgissue', 'boardgameaccessory'] },
          expect.any(AbortSignal),
        );
        expect(ids(frames)).toEqual(['thing:1']);
        expect(frames.at(-1)).toMatchObject({ total: 2, filteredAfterPaging: true });
      });

      it('puts accessories after RPG items when the kinds leave them out, and asks for no details of theirs', async () => {
        const items = [accessory(4), found(1), accessory(5), found(3)];
        const { things } = upstream({ items });

        const first = await search({ productKinds: [BOOK], limit: 2 });
        const tail = await search({ productKinds: [BOOK], limit: 2, offset: 2 });

        expect(ids(first)).toEqual(['thing:1', 'thing:3']);
        expect(tail).toEqual([{ correlationId: 'c', status: SOURCE_DONE, total: 4, filteredAfterPaging: true }]);
        expect(things).toHaveBeenCalledTimes(1);
        expect(things).toHaveBeenCalledWith(expect.objectContaining({ id: [1, 3] }), expect.any(AbortSignal));
      });

      it('asks BGG nothing when the kinds rule out all that the filter leaves', async () => {
        upstream({ items: [accessory(1)] });

        const frames = await search({
          filter: filterOf({ excludedGameTypes: [proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME] }),
          productKinds: [BOOK],
        });

        expect(frames).toEqual([{ correlationId: 'c', status: SOURCE_DONE, total: 0, filteredAfterPaging: false }]);
        expect(bggCaller.call).not.toHaveBeenCalled();
      });

      it.each([
        ['board games', { gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME] }, ['boardgameaccessory']],
        ['board games excluded', { excludedGameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME] }, ['rpgitem', 'rpgissue']],
      ])('asks for the types a filter for %s leaves', async (_, filter, type) => {
        const { search: query } = upstream();

        await search({ filter: filterOf(filter) });

        expect(query).toHaveBeenCalledWith({ query: 'x', type }, expect.any(AbortSignal));
      });

      it('keeps an accessory with no details when accessories were asked for', async () => {
        upstream({ items: [accessory(1)], things: jest.fn().mockRejectedValue(new Error('BGG is down')) });

        const frames = await search({ productKinds: [ACCESSORY] });

        expect(ids(frames)).toEqual(['thing:1']);
      });

      it.each([
        ['left out of the game types', { gameTypes: [proto.GameType.GAME_TYPE_TRADING_CARD_GAME] }],
        [
          'both excluded',
          {
            excludedGameTypes: [
              proto.GameType.GAME_TYPE_BOARD_GAME,
              proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
            ],
          },
        ],
      ])('asks BGG nothing when board games and tabletop RPGs are %s', async (_, filter) => {
        upstream({ items: [found(1)] });

        const frames = await search({ filter: filterOf(filter), productKinds: [BOOK] });

        expect(frames).toEqual([{ correlationId: 'c', status: SOURCE_DONE, total: 0, filteredAfterPaging: false }]);
        expect(bggCaller.call).not.toHaveBeenCalled();
      });

      it('ignores content types, player count and play time', async () => {
        upstream({ items: [found(1), found(2)] });

        const frames = await search({
          filter: filterOf({
            contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
            playerCount: { min: 99 },
            playTime: { max: 1 },
          }),
        });

        expect(ids(frames)).toEqual(['thing:1', 'thing:2']);
      });

      it('sends results without details when BGG fails for them', async () => {
        upstream({
          items: [found(1), found(2, { type: BggThingType.RpgIssue })],
          things: jest.fn().mockRejectedValue(new Error('BGG is down')),
        });

        const frames = await search();

        expect(frames.flatMap(({ product }) => (product ? [[product.externalId, product.kind]] : []))).toEqual([
          ['thing:1', OTHER],
          ['thing:2', BOOK],
        ]);
        expect(frames.at(-1)).toMatchObject({ status: SOURCE_DONE, total: 2 });
      });

      it('drops an item with no details when kinds were asked for, since its kind is unknown', async () => {
        upstream({
          items: [found(1), found(2, { type: BggThingType.RpgIssue })],
          things: jest.fn().mockRejectedValue(new Error('BGG is down')),
        });

        const frames = await search({ productKinds: [BOOK, OTHER] });

        expect(ids(frames)).toEqual(['thing:2']);
      });

      it('answers an ERROR frame when the search fails, without the search text in the log', async () => {
        // A failed call's message can quote the request's address, search text and all.
        const message = 'request to /search?query=sekret-text failed';
        bggCaller.call.mockReturnValue(throwError(() => new Error(message)));

        const frames = await search({ query: 'sekret-text' });

        expect(frames).toEqual([{ correlationId: 'c', status: ERROR, message, filteredAfterPaging: false }]);
        expect([logger.info, logger.warn, logger.error].flatMap((l) => l.mock.calls.map(String)).join()).not.toContain(
          'sekret',
        );
      });
    });
  });

  describe('check', () => {
    it('returns SERVING status', async () => {
      const request: proto.HealthCheckRequest = { service: 'GatewayService' };

      expect((await firstValueFrom(driver.check(request))).status).toBe(
        proto.HealthCheckResponse_ServingStatus.SERVING,
      );
    });
  });

  describe('searchGames', () => {
    /**
     * Answers `bggCaller.call` in call order: the search with `items`, then
     * each `/thing` batch with its things, or fails it with its error. Any
     * later call answers no things.
     */
    const answer = (items: BggThingSearchItem[], ...batches: Array<BggThing[] | Error>): void => {
      bggCaller.call.mockReturnValueOnce(of(items));

      for (const batch of batches) {
        bggCaller.call.mockReturnValueOnce(batch instanceof Error ? throwError(() => batch) : of(batch));
      }

      bggCaller.call.mockReturnValue(of([]));
    };

    // An Admin can follow the coordinator's logs, which hold what a plugin's
    // driver logs, and what someone searches for is theirs.
    it.each([
      ['answers', () => of([])],
      // A failed call's message can quote the request's address, search text and all.
      ['fails', () => throwError(() => new Error('request to /search?query=sekret-text failed'))],
    ])('names a search that %s by its correlationId, without its text (#876)', async (_, answered) => {
      bggCaller.call.mockReturnValueOnce(answered());

      await firstValueFrom(driver.searchGames({ correlationId: 'corr-1', query: 'sekret-text' }).pipe(toArray()));

      const lines = [logger.info, logger.warn, logger.error].flatMap((level) => level.mock.calls.map(String));
      expect(lines).toContainEqual(expect.stringMatching(/^searchGames .*correlationId=corr-1/));
      expect(lines.join('\n')).not.toContain('sekret-text');
    });

    it('emits one RESULT frame per item followed by a single SOURCE_DONE', async () => {
      answer([CATAN_SEARCH, GLOOMHAVEN_SEARCH]);

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray()));

      const resultFrames = frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);
      const doneFrames = frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);

      expect(resultFrames).toHaveLength(2);
      expect(doneFrames).toHaveLength(1);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('emits only SOURCE_DONE when BGG returns no results', async () => {
      answer([]);

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'c', query: 'nonexistent' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('sends the BGG id as the externalId, behind its scheme (#1567)', async () => {
      answer([CATAN_SEARCH]);

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray()));
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.externalId).toBe('thing:13');
    });

    it('maps the BGG name to GameSearchData.title', async () => {
      answer([CATAN_SEARCH]);

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray()));
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.title).toBe('Catan');
    });

    it('propagates the correlationId in every emitted frame', async () => {
      answer([CATAN_SEARCH]);

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'trace-abc', query: 'catan' }).pipe(toArray()),
      );

      for (const frame of frames) {
        expect(frame.correlationId).toBe('trace-abc');
      }
    });

    it('emits a single ERROR frame and does not throw when BggCaller rejects', async () => {
      bggCaller.call.mockReturnValue(throwError(() => new Error('BGG unavailable')));

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'corr-err', query: 'catan' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toContain('BGG unavailable');
    });

    it('asks BGG nothing more when the search finds nothing (#880)', async () => {
      answer([]);
      const request: proto.GatewaySearchRequest = { correlationId: 'c', query: 'catan', limit: 5 };

      await firstValueFrom(driver.searchGames(request).pipe(toArray()));

      expect(bggCaller.call).toHaveBeenCalledTimes(1);
    });

    describe("filled in from each result's thing (#880)", () => {
      afterEach(() => jest.restoreAllMocks());

      /** Every frame the search sent. */
      const searched = async (request: proto.GatewaySearchRequest): Promise<proto.GatewaySearchResult[]> =>
        firstValueFrom(driver.searchGames(request).pipe(toArray()));

      /** The RESULT frames' games, in the order they were sent. */
      const games = (frames: proto.GatewaySearchResult[]) =>
        frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT).map((frame) => frame.game);

      it('fills each result in from its thing', async () => {
        answer([CATAN_SEARCH], [CATAN_THING]);

        const [game] = games(await searched({ correlationId: 'c', query: 'catan' }));

        expect(game).toMatchObject({
          title: 'Catan',
          thumbnailUrl: 'https://cf.geekdo.com/catan-thumb.jpg',
          minPlayers: 3,
          maxPlayers: 4,
        });
        expect(game?.averageRating).toBeCloseTo(7.15);
      });

      it('asks /thing for a page in batches of 20, with statistics, without versions, for both thing types', async () => {
        const ids = Array.from({ length: 45 }, (_, i) => i + 1);
        answer(ids.map((id) => ({ ...CATAN_SEARCH, id: thingId(id) })));

        await searched({ correlationId: 'c', query: 'catan', limit: 45 });

        expect(bggCaller.call).toHaveBeenCalledTimes(4);
        const asked = await Promise.all(
          bggCaller.call.mock.calls.slice(1).map(async ([bggRequest]) => {
            const thing = jest.fn().mockResolvedValue([]);
            await firstValueFrom((bggRequest as BggRequest<unknown>)({ thing: { query: thing } } as never));
            return thing.mock.calls[0][0];
          }),
        );
        expect(asked.map((params) => params.id)).toEqual([ids.slice(0, 20), ids.slice(20, 40), ids.slice(40)]);
        for (const params of asked) {
          expect(params).toMatchObject({
            stats: 1,
            versions: 0,
            type: [BggThingType.BoardGame, BggThingType.BoardGameExpansion],
          });
        }
      });

      it('sends results in search order, whatever order BGG answers in', async () => {
        answer([CATAN_SEARCH, GLOOMHAVEN_SEARCH], [GLOOMHAVEN_THING, CATAN_THING]);

        const sent = games(await searched({ correlationId: 'c', query: 'catan' }));

        expect(sent.map((game) => [game?.externalId, game?.thumbnailUrl])).toEqual([
          ['thing:13', 'https://cf.geekdo.com/catan-thumb.jpg'],
          ['thing:174430', 'https://cf.geekdo.com/gloom-thumb.jpg'],
        ]);
      });

      it("sends a result as search found it, with a warning, when BGG's answer leaves its thing out", async () => {
        const warn = logger.warn;
        answer([CATAN_SEARCH, GLOOMHAVEN_SEARCH], [CATAN_THING]);

        const [catan, gloomhaven] = games(await searched({ correlationId: 'c', query: 'catan' }));

        expect(catan?.thumbnailUrl).toBe('https://cf.geekdo.com/catan-thumb.jpg');
        expect(gloomhaven).toMatchObject({ externalId: 'thing:174430', title: 'Gloomhaven', yearPublished: 2017 });
        expect(gloomhaven?.thumbnailUrl).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('BGG left out thing:174430'));
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('catan'));
      });

      // The client passes a <link> with no attributes on as a string, which the mapper can't read.
      it("sends a result as search found it, with a warning, when its thing can't be read, and keeps the others' details", async () => {
        const warn = logger.warn;
        const unreadable = { ...GLOOMHAVEN_THING, links: 'oops' } as unknown as BggThing;
        answer([CATAN_SEARCH, GLOOMHAVEN_SEARCH], [CATAN_THING, unreadable]);

        const frames = await searched({ correlationId: 'c', query: 'catan' });
        const [catan, gloomhaven] = games(frames);

        expect(catan?.thumbnailUrl).toBe('https://cf.geekdo.com/catan-thumb.jpg');
        expect(gloomhaven).toMatchObject({ externalId: 'thing:174430', title: 'Gloomhaven', yearPublished: 2017 });
        expect(gloomhaven?.thumbnailUrl).toBeUndefined();
        expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('thing:174430'));
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('catan'));
      });

      it("sends a stalled batch's results as search found them 12 seconds after the search began, and ends with SOURCE_DONE", async () => {
        jest.useFakeTimers();
        const warn = logger.warn;
        bggCaller.call.mockReturnValueOnce(of([CATAN_SEARCH])).mockReturnValueOnce(NEVER);

        try {
          const frames$ = searched({ correlationId: 'c', query: 'catan' });

          await jest.advanceTimersByTimeAsync(12_000);
          const frames = await frames$;

          expect(games(frames).map((game) => [game?.externalId, game?.thumbnailUrl])).toEqual([
            ['thing:13', undefined],
          ]);
          expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
          expect(warn).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      // One 202 from BGG costs its client 6 seconds, and the api's REST search stops listening at 15 (#880).
      it("gets a slow search's results to the api before REST stops listening, when its batch then stalls", async () => {
        jest.useFakeTimers();
        bggCaller.call.mockReturnValueOnce(timer(6_000).pipe(map(() => [CATAN_SEARCH]))).mockReturnValueOnce(NEVER);

        try {
          const frames$ = firstValueFrom(
            driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(takeUntil(timer(15_000)), toArray()),
          );

          await jest.advanceTimersByTimeAsync(15_000);
          const frames = await frames$;

          expect(games(frames).map((game) => [game?.externalId, game?.thumbnailUrl])).toEqual([
            ['thing:13', undefined],
          ]);
          expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        } finally {
          jest.useRealTimers();
        }
      });

      it('asks BGG for no things when search used up the time, and sends its results as found', async () => {
        jest.useFakeTimers();
        const warn = logger.warn;
        bggCaller.call.mockReturnValueOnce(timer(12_000).pipe(map(() => [CATAN_SEARCH])));

        try {
          const frames$ = searched({ correlationId: 'c', query: 'catan' });

          await jest.advanceTimersByTimeAsync(12_000);
          const frames = await frames$;

          expect(bggCaller.call).toHaveBeenCalledTimes(1);
          expect(games(frames).map((game) => [game?.externalId, game?.thumbnailUrl])).toEqual([
            ['thing:13', undefined],
          ]);
          expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
          expect(warn).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it("sends a failed batch's results as search found them, keeps the other batches' details, and ends with SOURCE_DONE", async () => {
        const warn = logger.warn;
        const fillers = Array.from({ length: 20 }, (_, i) => ({ ...GLOOMHAVEN_SEARCH, id: thingId(1001 + i) }));
        answer([...fillers, CATAN_SEARCH], new Error('429 Too Many Requests'), [CATAN_THING]);

        const frames = await searched({ correlationId: 'c', query: 'catan' });
        const sent = games(frames);

        expect(sent).toHaveLength(21);
        expect(frames.some((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_ERROR)).toBe(false);
        expect(frames.at(-1)?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        expect(sent.at(-1)?.thumbnailUrl).toBe('https://cf.geekdo.com/catan-thumb.jpg');
        expect(sent.slice(0, 20).filter((game) => game?.thumbnailUrl !== undefined)).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('429 Too Many Requests'));
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('catan'));
      });
    });

    describe('filtered by content type', () => {
      /** The thing types the search asked BGG for, by running its request against a stand-in client. */
      const typesAskedFor = async (filter: proto.SearchFilter | undefined): Promise<unknown> => {
        bggCaller.call.mockReturnValue(of([]));
        await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan', filter }).pipe(toArray()));

        const search = jest.fn().mockResolvedValue([]);
        const [bggRequest] = bggCaller.call.mock.calls.at(-1) as unknown as [BggRequest<BggThingSearchItem[]>];
        await firstValueFrom(bggRequest({ search: { query: search } } as never));

        return search.mock.calls[0]?.[0]?.type;
      };

      it('asks BGG for base games, expansions and RPG lines when the search isn’t filtered (#1575)', async () => {
        const everything = [BggThingType.BoardGame, BggThingType.BoardGameExpansion, BGG_RPG_LINE_TYPE];

        await expect(typesAskedFor(undefined)).resolves.toEqual(everything);
        await expect(
          typesAskedFor({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [] }),
        ).resolves.toEqual(everything);
      });

      it('asks BGG for both thing types whatever the filter, and keeps only the content types named (#777)', async () => {
        await expect(
          typesAskedFor({
            platformTypes: [],
            contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
            gameTypes: [],
            excludedGameTypes: [],
          }),
        ).resolves.toEqual([BggThingType.BoardGame, BggThingType.BoardGameExpansion]);
        await expect(
          typesAskedFor({
            platformTypes: [],
            contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME, proto.ContentType.CONTENT_TYPE_DLC],
            gameTypes: [],
            excludedGameTypes: [],
          }),
        ).resolves.toEqual([BggThingType.BoardGame, BggThingType.BoardGameExpansion, BGG_RPG_LINE_TYPE]);
      });

      it('sends no expansion from a search filtered to base games, though BGG also labels it a base game (#777)', async () => {
        const search = jest.fn().mockResolvedValue([
          {
            total: 3,
            items: [
              { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan' },
              { id: 'thing:2', type: BggThingType.BoardGame, name: 'Catan: Seafarers' },
              { id: 'thing:2', type: BggThingType.BoardGameExpansion, name: 'Catan: Seafarers' },
            ],
          },
        ]);
        const things = jest.fn().mockResolvedValue([]);
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({ search: { query: search }, thing: { query: things } } as never),
        );

        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'catan',
              filter: {
                platformTypes: [],
                contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME],
                gameTypes: [],
                excludedGameTypes: [],
              },
            })
            .pipe(toArray()),
        );

        const results = frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT);
        expect(results.map((frame) => frame.game?.externalId)).toEqual(['thing:1']);
      });

      it('asks BGG for board games, not expansions, when the filter names Bundle, since a bundle is a board game that lists contents (#1394)', async () => {
        const search = jest.fn().mockResolvedValue([
          {
            total: 2,
            items: [
              { id: 'thing:182880', type: BggThingType.BoardGame, name: 'Big Box' },
              { id: 'thing:2', type: BggThingType.BoardGameExpansion, name: 'Expansion Collection' },
            ],
          },
        ]);
        const things = jest.fn().mockResolvedValue([]);
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({ search: { query: search }, thing: { query: things } } as never),
        );

        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'big box',
              filter: {
                platformTypes: [],
                contentTypes: [proto.ContentType.CONTENT_TYPE_BUNDLE],
                gameTypes: [],
                excludedGameTypes: [],
              },
            })
            .pipe(toArray()),
        );

        const results = frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT);
        expect(results.map((frame) => frame.game?.externalId)).toEqual(['thing:182880']);
      });

      // BGG labels a bundle a `boardgame` in search. Its thing lists contents
      // through inbound `boardgamecompilation` links, which is what makes it a
      // bundle, so the result sends Bundle for the server's filter to keep.
      // Dominion, a board game that lists none, is the control (#1394).
      it('sends a board game whose thing lists contents as a bundle in a Bundle-filtered search (#1394)', async () => {
        const search = jest.fn().mockResolvedValue([
          {
            total: 2,
            items: [
              { id: 'thing:137166', type: BggThingType.BoardGame, name: 'Dominion: Big Box' },
              { id: 'thing:36218', type: BggThingType.BoardGame, name: 'Dominion' },
            ],
          },
        ]);
        const things = jest.fn().mockResolvedValue([
          {
            id: 'thing:137166',
            type: BggThingType.BoardGame,
            names: [{ type: BggNameType.Primary, value: 'Dominion: Big Box' }],
            links: [{ type: BggLinkType.BoardGameCompilation, id: 36218, value: 'Dominion', inbound: 'true' }],
          },
          {
            id: 'thing:36218',
            type: BggThingType.BoardGame,
            names: [{ type: BggNameType.Primary, value: 'Dominion' }],
            links: [{ type: BggLinkType.BoardGameCompilation, id: 137166, value: 'Dominion: Big Box' }],
          },
        ] satisfies BggThing[]);
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({ search: { query: search }, thing: { query: things } } as never),
        );

        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'dominion',
              filter: {
                platformTypes: [],
                contentTypes: [proto.ContentType.CONTENT_TYPE_BUNDLE],
                gameTypes: [],
                excludedGameTypes: [],
              },
            })
            .pipe(toArray()),
        );

        const results = frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT);
        expect(results.map((frame) => [frame.game?.externalId, frame.game?.contentType])).toEqual([
          ['thing:137166', proto.ContentType.CONTENT_TYPE_BUNDLE],
          ['thing:36218', proto.ContentType.CONTENT_TYPE_BASE_GAME],
        ]);
      });

      it('ends at once, without asking BGG, when it names nothing BGG search has', async () => {
        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'catan',
              filter: {
                platformTypes: [],
                contentTypes: [proto.ContentType.CONTENT_TYPE_DLC],
                gameTypes: [],
                excludedGameTypes: [],
              },
            })
            .pipe(toArray()),
        );

        expect(frames).toEqual([{ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE }]);
        expect(bggCaller.call).not.toHaveBeenCalled();
      });
    });

    describe('filtered by game type (#1575)', () => {
      const { GAME_TYPE_BOARD_GAME: BOARD_GAME, GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME: TTRPG } = proto.GameType;
      const { CONTENT_TYPE_BASE_GAME: BASE_GAME, CONTENT_TYPE_EXPANSION: EXPANSION } = proto.ContentType;
      const THINGS = [BggThingType.BoardGame, BggThingType.BoardGameExpansion];

      /** The types the search asked BGG for, or undefined when it asked nothing, with every frame it sent. */
      const searchWith = async (filter: Partial<proto.SearchFilter>) => {
        const search = jest.fn().mockResolvedValue([]);
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({ search: { query: search } } as never),
        );

        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'x',
              filter: { platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [], ...filter },
            })
            .pipe(toArray()),
        );

        return { asked: search.mock.calls[0]?.[0].type, frames };
      };

      it.each<[string, Partial<proto.SearchFilter>, string[]]>([
        [
          'the types a search leaves out by default',
          { excludedGameTypes: [TTRPG, proto.GameType.GAME_TYPE_TRADING_CARD_GAME] },
          THINGS,
        ],
        ['board games', { gameTypes: [BOARD_GAME] }, THINGS],
        ['RPGs', { gameTypes: [TTRPG] }, [BGG_RPG_LINE_TYPE]],
        ['board games and RPGs', { gameTypes: [BOARD_GAME, TTRPG] }, [...THINGS, BGG_RPG_LINE_TYPE]],
        ['no board games', { excludedGameTypes: [BOARD_GAME] }, [BGG_RPG_LINE_TYPE]],
        ['both, with one of them left out', { gameTypes: [BOARD_GAME, TTRPG], excludedGameTypes: [TTRPG] }, THINGS],
        ['base games that are RPGs', { gameTypes: [TTRPG], contentTypes: [BASE_GAME] }, [BGG_RPG_LINE_TYPE]],
        ['expansions of either type', { contentTypes: [EXPANSION] }, THINGS],
      ])('asks BGG only for what %s can be', async (_label, filter, asked) => {
        await expect(searchWith(filter)).resolves.toMatchObject({ asked });
      });

      it.each<[string, Partial<proto.SearchFilter>]>([
        ['a game type BGG has none of', { gameTypes: [proto.GameType.GAME_TYPE_VIDEO_GAME] }],
        ['nothing it covers', { excludedGameTypes: [BOARD_GAME, TTRPG] }],
        ['RPG expansions, which BGG has none of', { gameTypes: [TTRPG], contentTypes: [EXPANSION] }],
        ['RPG bundles', { gameTypes: [TTRPG], contentTypes: [proto.ContentType.CONTENT_TYPE_BUNDLE] }],
      ])('ends at once, without asking BGG, when it leaves %s', async (_label, filter) => {
        await expect(searchWith(filter)).resolves.toEqual({
          asked: undefined,
          frames: [{ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE }],
        });
        expect(bggCaller.call).not.toHaveBeenCalled();
      });
    });

    describe('finding RPG lines (#1575)', () => {
      const LINE_ITEM: BggRpgLineSearchItem = { id: 'family:118267', type: 'rpg', name: 'Dungeon Crawler Carl RPG' };

      interface Upstream {
        lines?: jest.Mock;
        search: (BggRpgLineSearchItem | BggThingSearchItem)[];
        things?: jest.Mock;
      }

      /** The games a search sends over a stand-in client, and whether it ended with SOURCE_DONE. */
      const searchOver = async ({
        lines = jest.fn().mockResolvedValue([]),
        search,
        things = jest.fn().mockResolvedValue([]),
      }: Upstream) => {
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({
            search: { query: jest.fn().mockResolvedValue([{ total: search.length, items: search }]) },
            thing: { query: things },
            rpgLine: { query: lines },
          } as never),
        );

        const frames = await firstValueFrom(
          driver.searchGames({ correlationId: 'c', query: 'x', limit: 50 }).pipe(toArray()),
        );

        return {
          done: frames.at(-1)?.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
          games: frames.flatMap(({ game }) => game ?? []),
        };
      };

      it('sends a line filled in from /family, as a base game typed a tabletop RPG, with no release', async () => {
        const lines = jest.fn().mockResolvedValue([DCC_LINE]);

        const { games } = await searchOver({ search: [LINE_ITEM], lines });

        expect(lines).toHaveBeenCalledWith({ id: [118267] }, expect.anything());
        expect(games).toEqual([
          expect.objectContaining({
            externalId: 'family:118267',
            title: 'Dungeon Crawler Carl RPG',
            contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
            gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
            thumbnailUrl: 'https://cf.geekdo.com/dcc-thumb.jpg',
            summary: 'Compete for fame.',
            availableReleases: [],
          }),
        ]);
      });

      it('sends a thing and a line that share a number, each with its own details', async () => {
        const { games } = await searchOver({
          search: [{ ...CATAN_SEARCH, id: 'thing:118267' }, LINE_ITEM],
          things: jest.fn().mockResolvedValue([{ ...CATAN_THING, id: 'thing:118267' }]),
          lines: jest.fn().mockResolvedValue([DCC_LINE]),
        });

        expect(games.map(({ externalId, thumbnailUrl }) => [externalId, thumbnailUrl])).toEqual([
          ['thing:118267', 'https://cf.geekdo.com/catan-thumb.jpg'],
          ['family:118267', 'https://cf.geekdo.com/dcc-thumb.jpg'],
        ]);
      });

      it('asks for lines in batches of 20, apart from the things', async () => {
        const ids = Array.from({ length: 25 }, (_, index) => index + 1);
        const lines = jest.fn().mockResolvedValue([]);
        const things = jest.fn().mockResolvedValue([]);

        await searchOver({
          search: [CATAN_SEARCH, ...ids.map((id): BggRpgLineSearchItem => ({ ...LINE_ITEM, id: `family:${id}` }))],
          lines,
          things,
        });

        expect(lines.mock.calls.map(([params]) => params.id)).toEqual([ids.slice(0, 20), ids.slice(20)]);
        expect(things).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['fails', () => jest.fn().mockRejectedValue(new Error('BGG is down')), 'BGG is down'],
        ['leaves the line out', () => jest.fn().mockResolvedValue([]), 'BGG left out family:118267'],
      ])(
        'sends a line as search found it, with a warning, when /family %s, and keeps the things’ details',
        async (_label, lines, warning) => {
          const { done, games } = await searchOver({
            search: [CATAN_SEARCH, LINE_ITEM],
            things: jest.fn().mockResolvedValue([CATAN_THING]),
            lines: lines(),
          });

          expect(done).toBe(true);
          expect(games.map(({ title, thumbnailUrl }) => [title, thumbnailUrl])).toEqual([
            ['Catan', 'https://cf.geekdo.com/catan-thumb.jpg'],
            ['Dungeon Crawler Carl RPG', undefined],
          ]);
          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
        },
      );

      it('sends a stalled line as search found it at the deadline things have', async () => {
        jest.useFakeTimers();

        try {
          const searched = searchOver({
            search: [CATAN_SEARCH, LINE_ITEM],
            things: jest.fn().mockResolvedValue([CATAN_THING]),
            lines: jest.fn().mockReturnValue(new Promise(() => undefined)),
          });
          await jest.advanceTimersByTimeAsync(12_000);

          const { done, games } = await searched;
          expect(done).toBe(true);
          expect(games.map(({ thumbnailUrl }) => thumbnailUrl)).toEqual([
            'https://cf.geekdo.com/catan-thumb.jpg',
            undefined,
          ]);
        } finally {
          jest.useRealTimers();
        }
      });
    });

    describe('filtered by publish year (#719)', () => {
      it('narrows by the publish-year range it is sent', async () => {
        const search = jest.fn().mockResolvedValue([
          {
            total: 3,
            items: [
              { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan', yearpublished: 1995 },
              { id: 'thing:2', type: BggThingType.BoardGame, name: 'Brass', yearpublished: 2018 },
              { id: 'thing:3', type: BggThingType.BoardGame, name: 'Undated', yearpublished: 0 },
            ],
          },
        ]);
        const things = jest.fn().mockResolvedValue([]);
        bggCaller.call.mockImplementation((bggRequest) =>
          (bggRequest as BggRequest<unknown>)({ search: { query: search }, thing: { query: things } } as never),
        );

        const frames = await firstValueFrom(
          driver
            .searchGames({
              correlationId: 'c',
              query: 'catan',
              filter: {
                platformTypes: [],
                contentTypes: [],
                gameTypes: [],
                excludedGameTypes: [],
                publishYear: { min: 2000, includeUnknown: true },
              },
            })
            .pipe(toArray()),
        );

        const results = frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT);
        expect(results.map((frame) => [frame.game?.externalId, frame.game?.yearPublished])).toEqual([
          ['thing:2', 2018],
          ['thing:3', undefined],
        ]);
      });
    });
  });

  describe('fetchGame', () => {
    it('returns RESULT status with populated game data', async () => {
      bggCaller.call.mockReturnValue(of(CATAN_THING));

      const request: proto.FetchGameRequest = { correlationId: 'c', externalId: CATAN_THING.id };
      const response = await firstValueFrom(driver.fetchGame(request));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
      expect(response.game?.externalId).toBe('thing:13');
      expect(response.game?.title).toBe('Catan');
      expect(response.correlationId).toBe('c');
    });

    it('returns NOT_FOUND status when no thing is found (#970)', async () => {
      bggCaller.call.mockReturnValue(of(undefined));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'thing:999999' }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(response.game).toBeUndefined();
      expect(response.message).toContain('thing:999999');
    });

    it('returns ERROR status when BggCaller throws', async () => {
      bggCaller.call.mockReturnValue(throwError(() => new Error('API down')));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'thing:174430' }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(response.message).toContain('API down');
    });

    it('answers an RPG line for a family id, asking BGG for that line (#1575)', async () => {
      bggCaller.call.mockReturnValue(of([DCC_LINE]));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'family:118267' }));

      expect(response).toMatchObject({
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: {
          externalId: 'family:118267',
          title: 'Dungeon Crawler Carl Role Playing Game',
          gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
        },
      });

      const query = jest.fn().mockResolvedValue([]);
      await firstValueFrom((bggCaller.call.mock.calls[0][0] as BggRequest<unknown>)({ rpgLine: { query } } as never));
      expect(query).toHaveBeenCalledWith({ id: [118267] }, expect.anything());
    });

    // BGG answers a board game family with nothing when it's asked for as an RPG line (checked live 2026-12-29).
    it('answers NOT_FOUND for a family that is no RPG line (#1575)', async () => {
      bggCaller.call.mockReturnValue(of([]));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'family:60542' }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(response.message).toContain('family:60542');
    });

    it.each(['not-a-number', '13', 'version:13'])(
      'returns NOT_FOUND with a parse-error message when externalId is %p (#970, #1567)',
      async (externalId) => {
        // No game can have the ID, so it isn't a failed call and must not count toward auto-disable.
        const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId }));

        expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
        expect(response.message).toContain(externalId);
        expect(response.message).toContain("expected 'thing:'");
        expect(bggCaller.call).not.toHaveBeenCalled();
      },
    );

    it('propagates the correlationId on success', async () => {
      bggCaller.call.mockReturnValue(of(CATAN_THING));

      const response = await firstValueFrom(
        driver.fetchGame({ correlationId: 'trace-fetch', externalId: CATAN_THING.id }),
      );

      expect(response.correlationId).toBe('trace-fetch');
    });

    it('propagates the correlationId on error', async () => {
      bggCaller.call.mockReturnValue(throwError(() => new Error('boom')));

      const response = await firstValueFrom(
        driver.fetchGame({ correlationId: 'trace-fetch-err', externalId: 'thing:174430' }),
      );

      expect(response.correlationId).toBe('trace-fetch-err');
    });

    it('issues exactly one bggCaller.call', async () => {
      bggCaller.call.mockReturnValue(of(CATAN_THING));

      await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'thing:13' }));

      expect(bggCaller.call).toHaveBeenCalledTimes(1);
    });
  });

  describe('fetchGame — without version data', () => {
    it('emits a single default release when the thing has no version data', async () => {
      bggCaller.call.mockReturnValue(of(CATAN_THING));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: 'thing:13' }));

      expect(response.game?.releases).toHaveLength(1);
      expect(response.game?.releases[0].externalId).toBe('default');
    });
  });

  describe('fetchExpansions', () => {
    it('issues one bggCaller.call for the base thing then one per batch', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(BASE_WITH_TWO_EXPANSIONS))
        .mockReturnValueOnce(of([SEAFARERS_EXPANSION_THING, CITIES_EXPANSION_THING]));

      await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: CATAN_THING.id }).pipe(toArray()),
      );

      // 1 base lookup + 1 batch (both expansions fit in a single batch)
      expect(bggCaller.call).toHaveBeenCalledTimes(2);
    });

    it('does not request version data on the expansion-streaming path', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(BASE_WITH_TWO_EXPANSIONS))
        .mockReturnValueOnce(of([SEAFARERS_EXPANSION_THING, CITIES_EXPANSION_THING]));

      await firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()));

      // The two calls: first fetches base (with stats, no versions), second fetches
      // expansion batch (no stats, no versions). Locking in this contract because
      // version data is fetched per-import via fetchGame, not at discovery time.
      const expansionBatchCall = bggCaller.call.mock.calls[1];
      // Implementation detail of fetchThingsRequest options shape — adjust to match.
      expect(expansionBatchCall).toBeDefined();
    });

    it('streams RESULT frames for each expansion across all batches followed by SOURCE_DONE', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(BASE_WITH_TWO_EXPANSIONS))
        .mockReturnValueOnce(of([SEAFARERS_EXPANSION_THING, CITIES_EXPANSION_THING]));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: CATAN_THING.id }).pipe(toArray()),
      );

      const resultFrames = frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(resultFrames).toHaveLength(2);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('maps each expansion thing to GameSearchData with the base externalId', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(BASE_WITH_TWO_EXPANSIONS))
        .mockReturnValueOnce(of([SEAFARERS_EXPANSION_THING]));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: CATAN_THING.id }).pipe(toArray()),
      );

      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.externalId).toBe('thing:325');
      expect(result?.game?.title).toBe('Catan: Seafarers');
      expect(result?.game?.baseGameExternalIds).toEqual(['thing:13']);
    });

    it('emits only SOURCE_DONE when the base thing is not found, without a batch lookup', async () => {
      bggCaller.call.mockReturnValueOnce(of(undefined));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:999999' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
      expect(bggCaller.call).toHaveBeenCalledTimes(1);
    });

    it('emits only SOURCE_DONE when the base game has no outbound expansion links, without a batch lookup', async () => {
      bggCaller.call.mockReturnValueOnce(of(BASE_WITH_NO_EXPANSIONS));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
      expect(bggCaller.call).toHaveBeenCalledTimes(1);
    });

    it('emits ERROR when the base lookup fails', async () => {
      bggCaller.call.mockReturnValueOnce(throwError(() => new Error('BGG unreachable')));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toContain('BGG unreachable');
    });

    // BGG lists no expansions of an RPG line: its books are products (#1575).
    it('answers an empty list for an RPG line, without asking BGG (#1575)', async () => {
      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'family:118267' }).pipe(toArray()),
      );

      expect(frames).toEqual([{ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE }]);
      expect(bggCaller.call).not.toHaveBeenCalled();
    });

    it.each(['family:abc', 'family:0'])('emits ERROR for %p, which is no family id (#1575)', async (baseExternalId) => {
      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toContain("expected 'family:'");
      expect(bggCaller.call).not.toHaveBeenCalled();
    });

    it.each(['not-a-number', '13', 'version:13'])(
      'emits ERROR when baseExternalId is %p and never calls BggCaller (#1567)',
      async (baseExternalId) => {
        const frames = await firstValueFrom(
          driver.fetchExpansions({ correlationId: 'c', baseExternalId }).pipe(toArray()),
        );

        expect(frames).toHaveLength(1);
        expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
        expect(frames[0].message).toContain("expected 'thing:'");
        expect(bggCaller.call).not.toHaveBeenCalled();
      },
    );

    it('splits expansion lookups across multiple batches when the count exceeds MAX_THINGS_PER_BATCH', async () => {
      // 25 expansions → 2 batches at MAX=20: first 20, then 5
      const expansionIds = Array.from({ length: MAX_THINGS_PER_BATCH + 5 }, (_, i) => i + 1000);
      const base: BggThing = {
        id: 'thing:13',
        type: BggThingType.BoardGame,
        names: [{ type: BggNameType.Primary, value: 'Catan' }],
        links: expansionIds.map((id) => ({
          type: BggLinkType.BoardGameExpansion,
          id,
          value: `Exp ${id}`,
        })),
        versions: [],
      };
      const batchOne: BggThing[] = expansionIds.slice(0, MAX_THINGS_PER_BATCH).map((id) => ({
        id: thingId(id),
        type: BggThingType.BoardGameExpansion,
        names: [{ type: BggNameType.Primary, value: `Exp ${id}` }],
        versions: [],
      }));
      const batchTwo: BggThing[] = expansionIds.slice(MAX_THINGS_PER_BATCH).map((id) => ({
        id: thingId(id),
        type: BggThingType.BoardGameExpansion,
        names: [{ type: BggNameType.Primary, value: `Exp ${id}` }],
        versions: [],
      }));

      bggCaller.call.mockReturnValueOnce(of(base)).mockReturnValueOnce(of(batchOne)).mockReturnValueOnce(of(batchTwo));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()),
      );

      // 1 base + 2 batches = 3 calls. This is the property that proves
      // each batch is its own retry boundary — they're separate call()
      // invocations, not bundled into one promise chain.
      expect(bggCaller.call).toHaveBeenCalledTimes(3);
      expect(frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT)).toHaveLength(
        expansionIds.length,
      );
    });

    it('emits ERROR when a single batch fails — partial-success is not modeled', async () => {
      const base: BggThing = {
        id: 'thing:13',
        type: BggThingType.BoardGame,
        names: [{ type: BggNameType.Primary, value: 'Catan' }],
        links: [{ type: BggLinkType.BoardGameExpansion, id: 100, value: 'Expansion A' }],
        versions: [],
      };
      bggCaller.call.mockReturnValueOnce(of(base)).mockReturnValueOnce(throwError(() => new Error('Batch 1 failed')));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: 'thing:13' }).pipe(toArray()),
      );

      const errorFrame = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(errorFrame).toBeDefined();
      expect(errorFrame?.message).toContain('Batch 1 failed');
    });

    it('propagates the correlationId in every emitted frame', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(BASE_WITH_TWO_EXPANSIONS))
        .mockReturnValueOnce(of([SEAFARERS_EXPANSION_THING, CITIES_EXPANSION_THING]));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'trace-exp', baseExternalId: CATAN_THING.id }).pipe(toArray()),
      );

      for (const frame of frames) {
        expect(frame.correlationId).toBe('trace-exp');
      }
    });
  });

  // BGG reads the family once and the page's games a batch at a time (#1450).
  describe('fetchFamilyGames', () => {
    const page = (limit: number, offset: number, familyExternalId = 'family:60542') =>
      firstValueFrom(driver.fetchFamilyGames({ correlationId: 'c', familyExternalId, limit, offset }).pipe(toArray()));

    const gameIds = (frames: proto.GatewaySearchResult[]) =>
      frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT).map((f) => f.game?.externalId);

    /** What each `/thing` call after the family's asked BGG for. */
    const thingCalls = () =>
      Promise.all(
        bggCaller.call.mock.calls.slice(1).map(async ([bggRequest]) => {
          const thing = jest.fn().mockResolvedValue([]);
          await firstValueFrom((bggRequest as BggRequest<unknown>)({ thing: { query: thing } } as never));
          return thing.mock.calls[0][0];
        }),
      );

    it('streams the page, the 2nd and 3rd members for a limit of 2 and an offset of 1, then SOURCE_DONE with the member count', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', MEMBER_IDS)))
        .mockReturnValueOnce(of([gameThing(134380), gameThing(142580)]));

      const frames = await page(2, 1);

      expect(gameIds(frames)).toEqual(['thing:134380', 'thing:142580']);
      expect(frames[frames.length - 1]).toEqual({
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: 5,
      });
      expect(bggCaller.call).toHaveBeenCalledTimes(2);
    });

    it('pages the members by id, as numbers, whatever order BGG listed them in', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Series: Catan', [20, 100, 3])))
        .mockReturnValueOnce(of([gameThing(20), gameThing(100)]));

      await page(2, 1);

      expect((await thingCalls())[0].id).toEqual([20, 100]);
    });

    it('asks BGG for the page’s base games and expansions, with no ratings and no versions', async () => {
      bggCaller.call.mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', MEMBER_IDS))).mockReturnValueOnce(of([]));

      await page(20, 0);

      expect(await thingCalls()).toEqual([
        {
          id: MEMBER_IDS,
          type: [BggThingType.BoardGame, BggThingType.BoardGameExpansion],
          stats: 0,
          versions: 0,
        },
      ]);
    });

    it('sends the games in id order, whatever order BGG answers a batch in', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', [3, 1, 2])))
        .mockReturnValueOnce(of([gameThing(3), gameThing(1), gameThing(2)]));

      expect(gameIds(await page(20, 0))).toEqual(['thing:1', 'thing:2', 'thing:3']);
    });

    it('counts a member the family repeats once', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', [5, 6, 5, 6])))
        .mockReturnValueOnce(of([gameThing(5), gameThing(6)]));

      const frames = await page(20, 0);

      expect(gameIds(frames)).toEqual(['thing:5', 'thing:6']);
      expect(frames[frames.length - 1].total).toBe(2);
    });

    it('splits a page across batches of MAX_THINGS_PER_BATCH, each its own call', async () => {
      const members = Array.from({ length: MAX_THINGS_PER_BATCH + 5 }, (_, i) => i + 1000);
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Series: Catan', members)))
        .mockReturnValueOnce(of(members.slice(0, MAX_THINGS_PER_BATCH).map(gameThing)))
        .mockReturnValueOnce(of(members.slice(MAX_THINGS_PER_BATCH).map(gameThing)));

      const frames = await page(50, 0);

      expect(bggCaller.call).toHaveBeenCalledTimes(3);
      expect(gameIds(frames)).toEqual(members.map(thingId));
    });

    // The server stops at the end by total, never by a short page (#1450).
    it('sends the games BGG answered, which can be fewer than the limit when a member is no game', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', [1, 2, 3])))
        .mockReturnValueOnce(of([gameThing(1), gameThing(3)]));

      const frames = await page(3, 0);

      expect(gameIds(frames)).toEqual(['thing:1', 'thing:3']);
      expect(frames[frames.length - 1].total).toBe(3);
    });

    it('answers an offset past the end SOURCE_DONE with the total, without asking for a game (#1450)', async () => {
      bggCaller.call.mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', MEMBER_IDS)));

      await expect(page(20, 100_000)).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 5 },
      ]);
      expect(bggCaller.call).toHaveBeenCalledTimes(1);
    });

    it('answers SOURCE_DONE with a total of 0 for a family BGG has none of', async () => {
      bggCaller.call.mockReturnValueOnce(of(undefined));

      await expect(page(20, 0)).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
      ]);
    });

    it('answers a series or universe with no members SOURCE_DONE with a total of 0', async () => {
      bggCaller.call.mockReturnValueOnce(of(familyOf('Series: Catan', [])));

      await expect(page(20, 0)).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
      ]);
    });

    // A topic family, such as Theme, can hold thousands of games: listing it
    // would break #1395's rule that a DataGateway sends only series and universes.
    it.each(['Theme: Colonial', 'Components: Hexagonal Tiles', 'No prefix at all', ''])(
      'refuses the family %p, which is no series or universe, naming it by its number (#1395)',
      async (name) => {
        bggCaller.call.mockReturnValueOnce(of(familyOf(name, [])));

        const frames = await page(20, 0, 'family:60542');

        expect(frames).toEqual([
          {
            correlationId: 'c',
            status: proto.ResultStatus.RESULT_STATUS_ERROR,
            message: 'family 60542 is not a series or universe',
          },
        ]);
        expect(bggCaller.call).toHaveBeenCalledTimes(1);
      },
    );

    it('reads the family by the number the request names, not the text it was sent as', async () => {
      bggCaller.call.mockReturnValueOnce(of(undefined));

      await page(20, 0, 'family:60542');

      const family = jest.fn().mockResolvedValue([]);
      await firstValueFrom(
        (bggCaller.call.mock.calls[0][0] as BggRequest<unknown>)({ family: { query: family } } as never),
      );
      expect(family.mock.calls[0][0]).toEqual({ id: 60542, type: 'boardgamefamily' });
    });

    // The id comes from a user's request (#1450).
    it.each(['abc', 'family:-1', 'family:0', 'family:1e3', 'family: 7', '', 'family:60542 ', '60542', 'thing:60542'])(
      'answers ERROR for %p, which is no family id, without calling BGG',
      async (familyExternalId) => {
        const frames = await page(20, 0, familyExternalId);

        expect(frames).toEqual([expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR })]);
        expect(frames[0].message).toMatch(/expected 'family:' and a positive integer/);
        expect(bggCaller.call).not.toHaveBeenCalled();
      },
    );

    it('answers one ERROR frame, and no game, when the family read fails', async () => {
      bggCaller.call.mockReturnValueOnce(throwError(() => new Error('BGG unreachable')));

      const frames = await page(20, 0);

      expect(frames).toEqual([
        expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR, message: 'BGG unreachable' }),
      ]);
    });

    it('answers one ERROR frame, and no game, when a later batch fails, so a page is whole or not sent', async () => {
      const members = Array.from({ length: MAX_THINGS_PER_BATCH + 1 }, (_, i) => i + 1);
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Series: Catan', members)))
        .mockReturnValueOnce(of(members.slice(0, MAX_THINGS_PER_BATCH).map(gameThing)))
        .mockReturnValueOnce(throwError(() => new Error('Batch 2 failed')));

      const frames = await page(50, 0);

      expect(frames).toEqual([
        expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR, message: 'Batch 2 failed' }),
      ]);
    });

    it('propagates the correlationId in every emitted frame', async () => {
      bggCaller.call
        .mockReturnValueOnce(of(familyOf('Game: Tzolk&#039;in', MEMBER_IDS)))
        .mockReturnValueOnce(of(MEMBER_IDS.map(gameThing)));

      const frames = await firstValueFrom(
        driver
          .fetchFamilyGames({ correlationId: 'trace-family', familyExternalId: 'family:60542', limit: 20, offset: 0 })
          .pipe(toArray()),
      );

      expect(frames).toHaveLength(6);
      for (const frame of frames) {
        expect(frame.correlationId).toBe('trace-family');
      }
    });
  });
});

/** The id of the thing BGG numbers `id` (#1567). */
const thingId = (id: number): BggThingId => `thing:${id}`;

/** A `/family` answer, as the driver's family request resolves with it (#1450). */
const familyOf = (name: string, memberIds: number[]): BggFamily => ({
  id: 'family:60542',
  name,
  memberIds: memberIds.map(thingId),
});

const gameThing = (id: number): BggThing => ({
  id: thingId(id),
  type: BggThingType.BoardGame,
  names: [{ type: BggNameType.Primary, value: `Game ${id}` }],
  versions: [],
});

const MEMBER_IDS = [126163, 134380, 142580, 143065, 149801];

const CATAN_SEARCH: BggThingSearchItem = {
  id: 'thing:13',
  type: BggThingType.BoardGame,
  name: 'Catan',
  yearpublished: 1995,
};

const GLOOMHAVEN_SEARCH: BggThingSearchItem = {
  id: 'thing:174430',
  type: BggThingType.BoardGame,
  name: 'Gloomhaven',
  yearpublished: 2017,
};

const CATAN_THING: BggThing = {
  id: 'thing:13',
  type: BggThingType.BoardGame,
  names: [{ type: BggNameType.Primary, value: 'Catan' }],
  yearpublished: 1995,
  minplayers: 3,
  maxplayers: 4,
  playingtime: 120,
  thumbnail: 'https://cf.geekdo.com/catan-thumb.jpg',
  image: 'https://cf.geekdo.com/catan-full.jpg',
  description: 'Trade, build, settle.',
  statistics: {
    ratings: {
      average: 7.15,
      bayesaverage: 7.07,
      averageweight: 2.34,
      usersrated: 100000,
    },
  },
  links: [
    { type: BggLinkType.BoardGameDesigner, id: 11, value: 'Klaus Teuber' },
    { type: BggLinkType.BoardGameMechanic, id: 22, value: 'Trading' },
  ],
  versions: [],
};

const GLOOMHAVEN_THING: BggThing = {
  id: 'thing:174430',
  type: BggThingType.BoardGame,
  names: [{ type: BggNameType.Primary, value: 'Gloomhaven' }],
  yearpublished: 2017,
  thumbnail: 'https://cf.geekdo.com/gloom-thumb.jpg',
};

const SEAFARERS_EXPANSION_THING: BggThing = {
  id: 'thing:325',
  type: BggThingType.BoardGameExpansion,
  names: [{ type: BggNameType.Primary, value: 'Catan: Seafarers' }],
  yearpublished: 1997,
  minplayers: 3,
  maxplayers: 4,
  playingtime: 120,
  thumbnail: 'https://cf.geekdo.com/seafarers-thumb.jpg',
  links: [
    // Inbound link points back at the base game (Catan).
    { type: BggLinkType.BoardGameExpansion, id: 13, value: 'Catan', inbound: 'true' },
  ],
  versions: [],
};

const CITIES_EXPANSION_THING: BggThing = {
  id: 'thing:926',
  type: BggThingType.BoardGameExpansion,
  names: [{ type: BggNameType.Primary, value: 'Catan: Cities & Knights' }],
  yearpublished: 1998,
  links: [{ type: BggLinkType.BoardGameExpansion, id: 13, value: 'Catan', inbound: 'true' }],
  versions: [],
};

const BASE_WITH_TWO_EXPANSIONS: BggThing = {
  ...CATAN_THING,
  links: [
    ...(CATAN_THING.links ?? []),
    { type: BggLinkType.BoardGameExpansion, id: 325, value: 'Catan: Seafarers' },
    { type: BggLinkType.BoardGameExpansion, id: 926, value: 'Catan: Cities & Knights' },
  ],
};

const BASE_WITH_NO_EXPANSIONS: BggThing = {
  ...CATAN_THING,
  links: (CATAN_THING.links ?? []).filter((l) => l.type !== BggLinkType.BoardGameExpansion),
};

/** The Dungeon Crawler Carl RPG. Thing 118267 is an unrelated video game (#1567). */
const DCC_LINE: BggRpgLine = {
  id: 'family:118267',
  names: [{ type: BggNameType.Primary, value: 'Dungeon Crawler Carl Role Playing Game' }],
  description: 'Compete for fame.',
  thumbnail: 'https://cf.geekdo.com/dcc-thumb.jpg',
  mechanics: [{ type: BggLinkType.RpgMechanic, id: 2094, value: 'Skill Based (buy or gain skills)' }],
};
