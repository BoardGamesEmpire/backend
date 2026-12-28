import type { DriverLogger } from '@boardgamesempire/gateway-driver-contract';
import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { firstValueFrom, Observable, of, Subject, throwError } from 'rxjs';
import { toArray } from 'rxjs/operators';
import type { IgdbRequest } from './client/igdb-client.interface';
import { IgdbCaller } from './igdb-caller';
import { IgdbDriver } from './igdb.driver';
import type { IgdbGame } from './types';

// ---------------------------------------------------------------------------
// The driver's IgdbCaller is mocked, to isolate the driver from IGDB. Only its
// `call` method is exercised by the driver, and every IgdbCaller shares it.
// ---------------------------------------------------------------------------
jest.mock('./igdb-caller');

const VERSION = '1.2.3-test';

describe('IgdbDriver', () => {
  let driver: IgdbDriver;
  let logger: jest.Mocked<DriverLogger>;
  const igdbService = { call: jest.mocked(IgdbCaller.prototype.call) };

  beforeEach(() => {
    igdbService.call.mockReset();
    logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    driver = new IgdbDriver({
      fetch: createFakeFetch(() => ({})),
      credentials: () => ({ clientId: 'test-client-id', clientSecret: 'test-client-secret' }),
      version: VERSION,
      logger,
    });
  });

  afterEach(() => jest.clearAllMocks());

  describe('ping', () => {
    it('returns a response using the correlationId from the request', async () => {
      const request: proto.GatewayPingRequest = { correlationId: 'corr-ping-1' };
      const response = await firstValueFrom(driver.ping(request));
      expect(response.correlationId).toBe('corr-ping-1');
    });

    it('generates a correlationId when none is provided in the request', async () => {
      const response = await firstValueFrom(driver.ping({}));
      expect(response.correlationId).toBeTruthy();
      expect(typeof response.correlationId).toBe('string');
    });

    it('returns the gateway name "IgdbGateway"', async () => {
      expect((await firstValueFrom(driver.ping({}))).gatewayName).toBe('IgdbGateway');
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

    it('declares search, fetch, fetch games, fetch expansions, fetch family games and the lists of languages, platforms and categories', async () => {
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
        ]),
      );
    });

    // IGDB takes up to 500 rows in a query; the default keeps a group well inside that (#928).
    it('declares 50 as the most ids one fetch of games takes, unless it is given another', async () => {
      expect((await describeOnce({})).fetchGamesMaxIds).toBe(50);

      const smaller = new IgdbDriver({
        fetch: createFakeFetch(() => ({})),
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        version: VERSION,
        logger,
        fetchGamesMaxIds: 7,
      });

      expect((await firstValueFrom(smaller.describe({}))).fetchGamesMaxIds).toBe(7);
    });

    it.each([0, -1, 1.5, 501, Number.NaN])('refuses %p as the most ids one fetch of games takes (#928)', (value) => {
      expect(
        () =>
          new IgdbDriver({
            fetch: createFakeFetch(() => ({})),
            credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
            version: VERSION,
            logger,
            fetchGamesMaxIds: value,
          }),
      ).toThrow(/fetchGamesMaxIds/);
    });

    // IGDB has no mechanics to list (#718).
    it('declares list platforms and list categories, but not list mechanics', async () => {
      const { capabilities } = await describeOnce({});

      expect(capabilities).toEqual(
        expect.arrayContaining([
          proto.Capability.CAPABILITY_LIST_PLATFORMS,
          proto.Capability.CAPABILITY_LIST_CATEGORIES,
        ]),
      );
      expect(capabilities).not.toContain(proto.Capability.CAPABILITY_LIST_MECHANICS);
    });

    it('covers every video platform type, never tabletop', async () => {
      expect(new Set((await describeOnce({})).coverage?.platformTypes)).toEqual(
        new Set([
          proto.PlatformType.PLATFORM_TYPE_CONSOLE,
          proto.PlatformType.PLATFORM_TYPE_PC,
          proto.PlatformType.PLATFORM_TYPE_PORTABLE,
          proto.PlatformType.PLATFORM_TYPE_MOBILE,
          proto.PlatformType.PLATFORM_TYPE_ARCADE,
          proto.PlatformType.PLATFORM_TYPE_OTHER,
        ]),
      );
    });

    it('covers every content type its game types map to, and no accessories', async () => {
      expect(new Set((await describeOnce({})).coverage?.contentTypes)).toEqual(
        new Set([
          proto.ContentType.CONTENT_TYPE_BASE_GAME,
          proto.ContentType.CONTENT_TYPE_EXPANSION,
          proto.ContentType.CONTENT_TYPE_DLC,
          proto.ContentType.CONTENT_TYPE_STANDALONE_EXPANSION,
          proto.ContentType.CONTENT_TYPE_BUNDLE,
          proto.ContentType.CONTENT_TYPE_REMAKE,
          proto.ContentType.CONTENT_TYPE_REMASTER,
          proto.ContentType.CONTENT_TYPE_EXPANDED_EDITION,
          proto.ContentType.CONTENT_TYPE_PORT,
          proto.ContentType.CONTENT_TYPE_MOD,
        ]),
      );
    });

    it('declares publish year with platform type and content type', async () => {
      expect((await describeOnce({})).filterableAxes).toEqual([
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
      ]);
    });

    it('accepts BCP 47 tags before ISO 639-1 codes, sends BCP 47 tags, and wants the search language translated', async () => {
      expect((await describeOnce({})).languageCodeFormats).toEqual({
        acceptedRequestFormats: [
          proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
          proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_ISO_639_1,
        ],
        responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
        passthroughSearchLanguage: false,
      } satisfies proto.LanguageCodeFormats);
    });

    it('declares its free text as plain text', async () => {
      expect((await describeOnce({})).contentFormat).toBe(proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT);
    });
  });

  describe('the lists (#718)', () => {
    /** The offset a request asks IGDB from, read by running it against a recording client. */
    const offsetOf = async (request: IgdbRequest<unknown>): Promise<number> => {
      const offset = jest.fn();
      const client = new Proxy(
        {},
        {
          get: (_target, key) =>
            key === 'request'
              ? () => Promise.resolve({ data: [] })
              : (...args: unknown[]) => {
                  if (key === 'offset') {
                    offset(...args);
                  }

                  return client;
                },
        },
      );
      await request(client as never, new AbortController().signal);
      return offset.mock.calls[0]?.[0];
    };

    const platform = (id: number) => ({ id, name: `Platform ${id}`, platform_type: 1 });

    it('lists every platform, page by page, until a page comes back short (#718)', async () => {
      const full = Array.from({ length: 500 }, (_, index) => platform(index + 1));
      const short = [platform(501), platform(502), platform(503)];
      igdbService.call.mockReturnValueOnce(of(full)).mockReturnValueOnce(of(short));

      const response = await firstValueFrom(driver.listPlatforms({ correlationId: 'corr-platforms' }));

      expect(response.correlationId).toBe('corr-platforms');
      expect(response.platforms).toHaveLength(503);
      expect(response.platforms[502]).toMatchObject({ externalId: '503', name: 'Platform 503' });
      expect(igdbService.call).toHaveBeenCalledTimes(2);
      const [[first], [second]] = igdbService.call.mock.calls as [IgdbRequest<unknown>][];
      await expect(offsetOf(first)).resolves.toBe(0);
      await expect(offsetOf(second)).resolves.toBe(500);
    });

    it('asks once when the first page comes back short', async () => {
      igdbService.call.mockReturnValueOnce(of([platform(1)]));

      const response = await firstValueFrom(driver.listPlatforms({}));

      expect(response.platforms).toHaveLength(1);
      expect(igdbService.call).toHaveBeenCalledTimes(1);
    });

    it('maps a listed platform as a game’s platform is mapped', async () => {
      igdbService.call.mockReturnValueOnce(of([{ id: 39, name: 'iOS', abbreviation: 'iOS', platform_type: 4 }]));

      const response = await firstValueFrom(driver.listPlatforms({}));

      expect(response.platforms).toEqual([
        { externalId: '39', name: 'iOS', abbreviation: 'iOS', platformType: proto.PlatformType.PLATFORM_TYPE_MOBILE },
      ]);
    });

    it('lists IGDB’s genres as its categories', async () => {
      igdbService.call.mockReturnValueOnce(
        of([
          { id: 15, name: 'Strategy' },
          { id: 16, name: 'Turn-based strategy (TBS)' },
        ]),
      );

      const response = await firstValueFrom(driver.listCategories({ correlationId: 'corr-categories' }));

      expect(response).toEqual({
        correlationId: 'corr-categories',
        categories: [
          { externalId: '15', name: 'Strategy' },
          { externalId: '16', name: 'Turn-based strategy (TBS)' },
        ],
      });
    });

    it('fails the list when IGDB fails, rather than answering part of it', async () => {
      const full = Array.from({ length: 500 }, (_, index) => platform(index + 1));
      igdbService.call.mockReturnValueOnce(of(full)).mockReturnValueOnce(throwError(() => new Error('IGDB 503')));

      await expect(firstValueFrom(driver.listPlatforms({}))).rejects.toThrow('IGDB 503');
    });
  });

  // IGDB has no mechanics, so the driver declares none, and the server never
  // asks; a request that asks anyway is told UNIMPLEMENTED (#718, #1082).
  describe('listMechanics', () => {
    it('answers UNIMPLEMENTED, since IGDB has no mechanics', async () => {
      await expect(firstValueFrom(driver.listMechanics({ correlationId: 'corr-mechanics' }))).rejects.toMatchObject({
        code: 12,
        message: 'ListMechanics is not served by this DataGateway',
      });
      expect(igdbService.call).not.toHaveBeenCalled();
    });
  });

  // IGDB has no user accounts; describe doesn't declare the lookup, so the
  // server never asks (#1226).
  describe('findUpstreamAccount', () => {
    it('answers UNIMPLEMENTED without asking IGDB', async () => {
      await expect(
        firstValueFrom(driver.findUpstreamAccount({ correlationId: 'corr-find-account', username: 'ada' })),
      ).rejects.toMatchObject({ code: 12, message: 'FindUpstreamAccount is not served by this DataGateway' });
      expect(igdbService.call).not.toHaveBeenCalled();
    });

    it('does not declare the lookup', async () => {
      const { capabilities } = await firstValueFrom(driver.describe({}));

      expect(capabilities).not.toContain(proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT);
    });
  });

  // Neither official driver declares a product capability yet, so the server
  // never asks; a request that asks anyway is told UNIMPLEMENTED (#1572).
  describe('products (#1572)', () => {
    it.each([
      ['SearchProducts', () => driver.searchProducts({ correlationId: 'c', query: 'dice', productKinds: [] })],
      [
        'FetchProductsForGame',
        () =>
          driver.fetchProductsForGame({
            correlationId: 'c',
            gameExternalId: '13',
            limit: 20,
            offset: 0,
            productKinds: [],
          }),
      ],
      ['FetchProduct', () => driver.fetchProduct({ correlationId: 'c', externalId: '13' })],
    ])('answers %s UNIMPLEMENTED without asking IGDB', async (operation, call: () => Observable<unknown>) => {
      await expect(firstValueFrom(call())).rejects.toMatchObject({
        code: 12,
        message: `${operation} is not served by this DataGateway`,
      });
      expect(igdbService.call).not.toHaveBeenCalled();
    });

    it('does not declare them', async () => {
      const { capabilities } = await firstValueFrom(driver.describe({}));

      expect(capabilities).not.toContain(proto.Capability.CAPABILITY_SEARCH_PRODUCTS);
      expect(capabilities).not.toContain(proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME);
      expect(capabilities).not.toContain(proto.Capability.CAPABILITY_FETCH_PRODUCT);
    });
  });

  // One query serves the whole call, so a batched fetch costs IGDB one request (#928).
  describe('fetchGames (#928)', () => {
    const fetchGames = (externalIds: string[], driverUnderTest: IgdbDriver = driver) =>
      firstValueFrom(driverUnderTest.fetchGames({ correlationId: 'corr-fetch-games', externalIds }).pipe(toArray()));

    it('asks IGDB once, answering each found id with its game and a missing one NOT_FOUND', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME, DLC_GAME]));

      const answers = await fetchGames([String(BASE_GAME.id), '4242', String(DLC_GAME.id)]);

      expect(igdbService.call).toHaveBeenCalledTimes(1);
      expect(answers.map(({ externalId, status }) => [externalId, status])).toEqual([
        ['1942', proto.ResultStatus.RESULT_STATUS_RESULT],
        ['4242', proto.ResultStatus.RESULT_STATUS_NOT_FOUND],
        ['9001', proto.ResultStatus.RESULT_STATUS_RESULT],
      ]);
      expect(answers[0].game?.externalId).toBe('1942');
      expect(answers[1].game).toBeUndefined();
      expect(answers[1].message).toContain('4242');
      expect(answers.every(({ correlationId }) => correlationId === 'corr-fetch-games')).toBe(true);
    });

    it('answers a repeated id once', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      await expect(fetchGames(['1942', '1942'])).resolves.toHaveLength(1);
    });

    it('answers NOT_FOUND for every id when IGDB holds none, as it does for updates it leaves out', async () => {
      igdbService.call.mockReturnValue(of([]));

      const answers = await fetchGames(['8', '9']);

      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      ]);
    });

    // A malformed id answers NOT_FOUND on its own and stays out of the query, so
    // one bad id can't hold up the rest of the group (#970).
    it('answers a malformed id NOT_FOUND without asking IGDB for it, and fetches the rest', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const answers = await fetchGames(['1942', "1' | id > 0", '0x10']);

      expect(igdbService.call).toHaveBeenCalledTimes(1);
      const byId = new Map(answers.map((answer) => [answer.externalId, answer]));
      expect(byId.get('1942')?.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
      expect(byId.get("1' | id > 0")?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(byId.get("1' | id > 0")?.message).toMatch(/expected positive integer/);
      expect(byId.get('0x10')?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);

      const [request] = igdbService.call.mock.calls[0];
      const builder = fakeBuilder();
      await (request as IgdbRequest<unknown>)(builder as never, new AbortController().signal);
      expect(builder.where).toHaveBeenCalledWith('id = (1942) & game_type != 14');
    });

    it('asks IGDB nothing when every id is malformed', async () => {
      const answers = await fetchGames(['x', 'y']);

      expect(igdbService.call).not.toHaveBeenCalled();
      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      ]);
    });

    it('completes with none and asks IGDB nothing for no ids', async () => {
      await expect(fetchGames([])).resolves.toEqual([]);
      expect(igdbService.call).not.toHaveBeenCalled();
    });

    // Truncating would leave ids unanswered with nothing to say so (#925).
    it('refuses more distinct ids than its limit with INVALID_ARGUMENT, before asking IGDB', async () => {
      const ids = Array.from({ length: 51 }, (_, index) => String(index + 1));

      await expect(fetchGames(ids)).rejects.toMatchObject({ code: 3 });
      expect(igdbService.call).not.toHaveBeenCalled();
    });

    it('counts distinct ids, not repeats, against its limit, and takes exactly the limit', async () => {
      const ids = Array.from({ length: 50 }, (_, index) => String(index + 1));
      igdbService.call.mockReturnValue(of([]));

      await expect(fetchGames([...ids, ...ids])).resolves.toHaveLength(50);
    });

    it('uses the limit it was given', async () => {
      const smaller = new IgdbDriver({
        fetch: createFakeFetch(() => ({})),
        credentials: () => ({ clientId: 'id', clientSecret: 'secret' }),
        version: VERSION,
        logger,
        fetchGamesMaxIds: 2,
      });

      await expect(fetchGames(['1', '2', '3'], smaller)).rejects.toMatchObject({ code: 3 });
    });

    it('errors the stream when the call to IGDB fails', async () => {
      igdbService.call.mockReturnValue(throwError(() => new Error('API down')));

      await expect(fetchGames(['1942', '9001'])).rejects.toThrow('API down');
      expect(logger.error).toHaveBeenCalled();
    });

    // One unreadable game is about that game, so it answers ERROR on its own and
    // the others still go through (#928).
    it('answers a game it cannot read ERROR, and the others with their games', async () => {
      const unreadable = { ...DLC_GAME, platforms: 'oops' } as unknown as IgdbGame;
      igdbService.call.mockReturnValue(of([BASE_GAME, unreadable]));

      const answers = await fetchGames(['1942', '9001']);

      expect(answers.map(({ status }) => status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_RESULT,
        proto.ResultStatus.RESULT_STATUS_ERROR,
      ]);
      expect(answers[1].game).toBeUndefined();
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
    // An Admin can follow the coordinator's logs, which hold what a plugin's
    // driver logs, and what someone searches for is theirs.
    it.each([
      ['answers', () => of([BASE_GAME])],
      ['fails', () => throwError(() => new Error('API down'))],
    ])('names a search that %s by its correlationId, without its text (#876)', async (_, answered) => {
      igdbService.call.mockReturnValueOnce(answered());

      await firstValueFrom(driver.searchGames({ correlationId: 'corr-1', query: 'sekret-text' }).pipe(toArray()));

      const lines = [logger.info, logger.warn, logger.error].flatMap((level) => level.mock.calls.map(String));
      expect(lines).toContainEqual(expect.stringMatching(/^searchGames .*correlationId=corr-1/));
      expect(lines.join('\n')).not.toContain('sekret-text');
    });

    it('narrows the IGDB query by the request’s filter', async () => {
      igdbService.call.mockReturnValue(of([]));
      await firstValueFrom(
        driver
          .searchGames({
            correlationId: 'c',
            query: 'Hades',
            filter: {
              platformTypes: [proto.PlatformType.PLATFORM_TYPE_CONSOLE],
              contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
              gameTypes: [],
              excludedGameTypes: [],
            },
          })
          .pipe(toArray()),
      );

      const where = jest.fn().mockReturnThis();
      const client = {
        fields: jest.fn().mockReturnThis(),
        search: jest.fn().mockReturnThis(),
        where,
        limit: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        request: jest.fn().mockResolvedValue({ data: [] }),
      };
      const [igdbRequest] = igdbService.call.mock.calls[0] as unknown as [IgdbRequest<IgdbGame[]>];
      await igdbRequest(client as never, new AbortController().signal);

      expect(where).toHaveBeenCalledWith(expect.stringContaining('game_type = (2) & platforms.platform_type = (1)'));
    });

    it('ends at once, without asking IGDB, when the filter names nothing IGDB has', async () => {
      const frames = await firstValueFrom(
        driver
          .searchGames({
            correlationId: 'c',
            query: 'Catan',
            filter: {
              platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
              contentTypes: [],
              gameTypes: [],
              excludedGameTypes: [],
            },
          })
          .pipe(toArray()),
      );

      expect(frames).toEqual([{ correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE }]);
      expect(igdbService.call).not.toHaveBeenCalled();
    });

    it('emits one RESULT frame per game followed by a single SOURCE_DONE', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME, DLC_GAME]));

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray()));

      const resultFrames = frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);
      const doneFrames = frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);

      expect(resultFrames).toHaveLength(2);
      expect(doneFrames).toHaveLength(1);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('emits only SOURCE_DONE when IGDB returns no results', async () => {
      igdbService.call.mockReturnValue(of([]));

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'c', query: 'nonexistent' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    it('maps the IGDB id to externalId as a string', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray()));
      const resultFrame = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(resultFrame?.game?.externalId).toBe(String(BASE_GAME.id));
    });

    it('propagates the correlationId in every emitted frame', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'trace-abc', query: 'Hades' }).pipe(toArray()),
      );

      for (const frame of frames) {
        expect(frame.correlationId).toBe('trace-abc');
      }
    });

    it('emits a single ERROR frame and does not throw when IGDBService rejects', async () => {
      igdbService.call.mockReturnValue(throwError(() => new Error('IGDB unavailable')));

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'corr-err', query: 'Hades' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toContain('IGDB unavailable');
    });

    it('prefixes protocol-relative cover URLs with "https:"', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray()));
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.thumbnailUrl).toMatch(/^https:/);
      expect(result?.game?.thumbnailUrl).not.toMatch(/^\/\//);
    });

    it('sends parent_game as the base game of a DLC (#971)', async () => {
      igdbService.call.mockReturnValue(of([DLC_GAME]));

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'dlc' }).pipe(toArray()));
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.baseGameExternalIds).toEqual([String(DLC_GAME.parent_game)]);
    });

    it('sends version_parent as the base game of a standalone expansion (#971)', async () => {
      igdbService.call.mockReturnValue(of([STANDALONE_EXPANSION]));

      const frames = await firstValueFrom(
        driver.searchGames({ correlationId: 'c', query: 'standalone' }).pipe(toArray()),
      );
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.baseGameExternalIds).toEqual([String(STANDALONE_EXPANSION.version_parent)]);
    });

    it('sends no base game for a base game (#971)', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const frames = await firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades' }).pipe(toArray()));
      const result = frames.find((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT);

      expect(result?.game?.baseGameExternalIds).toEqual([]);
    });
  });

  describe('fetchGame', () => {
    it('returns RESULT status with populated game data', async () => {
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const request: proto.FetchGameRequest = { correlationId: 'c', externalId: String(BASE_GAME.id) };
      const response = await firstValueFrom(driver.fetchGame(request));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
      expect(response.game?.externalId).toBe(String(BASE_GAME.id));
      expect(response.correlationId).toBe('c');
    });

    it('answers an empty fetch, as for an update, with the no-game NOT_FOUND frame (#1396, #970)', async () => {
      igdbService.call.mockReturnValue(of([]));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '9999' }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(response.message).toBe("No game found for externalId '9999'");
    });

    it('returns ERROR status when IGDBService throws', async () => {
      igdbService.call.mockReturnValue(throwError(() => new Error('API down')));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '9999' }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(response.message).toContain('API down');
    });

    it('answers NOT_FOUND for a malformed external ID without calling IGDB (#970)', async () => {
      // The external ID comes from a user's request, and IGDB's query language doesn't escape it (#1067).
      igdbService.call.mockReturnValue(of([BASE_GAME]));

      const response = await firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: "1' | id > 0" }));

      expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
      expect(response.message).toMatch(/expected positive integer/);
      expect(igdbService.call).not.toHaveBeenCalled();
    });
  });

  describe('fetchExpansions', () => {
    it('streams RESULT frames for each expansion followed by SOURCE_DONE', async () => {
      igdbService.call.mockReturnValue(of([DLC_GAME]));

      const request: proto.FetchExpansionsRequest = { correlationId: 'c', baseExternalId: String(BASE_GAME.id) };
      const frames = await firstValueFrom(driver.fetchExpansions(request).pipe(toArray()));

      expect(frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT)).toHaveLength(1);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
    });

    // IGDB answers 500 at most, so a game with more expansions needs a next page (#1092).
    it('asks for the next page when a page is full, and streams every game of both (#1092)', async () => {
      igdbService.call.mockReturnValueOnce(of(gamesOnPage(0, 500))).mockReturnValueOnce(of(gamesOnPage(500, 1)));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942' }).pipe(toArray()),
      );

      expect(frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT)).toHaveLength(501);
      expect(frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE)).toHaveLength(1);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
      expect(igdbService.call).toHaveBeenCalledTimes(2);
    });

    it('asks once more when a page is exactly full, and stops at the empty page after it (#1092)', async () => {
      igdbService.call.mockReturnValueOnce(of(gamesOnPage(0, 500))).mockReturnValueOnce(of([]));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942' }).pipe(toArray()),
      );

      expect(frames.filter((f) => f.status === proto.ResultStatus.RESULT_STATUS_RESULT)).toHaveLength(500);
      expect(frames[frames.length - 1].status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
      expect(igdbService.call).toHaveBeenCalledTimes(2);
    });

    it('asks for no second page when the first is short (#1092)', async () => {
      igdbService.call.mockReturnValue(of(gamesOnPage(0, 499)));

      await firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942' }).pipe(toArray()));

      expect(igdbService.call).toHaveBeenCalledTimes(1);
    });

    it('answers one ERROR frame and no RESULT frames when a later page fails (#1092)', async () => {
      igdbService.call
        .mockReturnValueOnce(of(gamesOnPage(0, 500)))
        .mockReturnValueOnce(throwError(() => new Error('IGDB unreachable')));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942' }).pipe(toArray()),
      );

      // The list is whole or it isn't served: a half list would import as if it were all (#718).
      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
    });

    it('emits an ERROR frame when IGDBService throws', async () => {
      igdbService.call.mockReturnValue(throwError(() => new Error('IGDB unreachable')));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942' }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toContain('IGDB unreachable');
    });

    it('answers ERROR for a malformed external ID without calling IGDB', async () => {
      // As fetchGame does: the base game's external ID comes from a user's request too (#1067).
      igdbService.call.mockReturnValue(of([DLC_GAME]));

      const frames = await firstValueFrom(
        driver.fetchExpansions({ correlationId: 'c', baseExternalId: "1' | id > 0" }).pipe(toArray()),
      );

      expect(frames).toHaveLength(1);
      expect(frames[0].status).toBe(proto.ResultStatus.RESULT_STATUS_ERROR);
      expect(frames[0].message).toMatch(/expected positive integer/);
      expect(igdbService.call).not.toHaveBeenCalled();
    });
  });

  // IGDB pages a family's games by offset, sorted by id, and counts them in a
  // second call, so `total` covers every page (#1450).
  describe('fetchFamilyGames', () => {
    const request = (overrides: Partial<proto.FetchFamilyGamesRequest> = {}): proto.FetchFamilyGamesRequest => ({
      correlationId: 'c',
      familyExternalId: 'franchise:7',
      limit: 20,
      offset: 0,
      ...overrides,
    });

    const frames = (overrides?: Partial<proto.FetchFamilyGamesRequest>) =>
      firstValueFrom(driver.fetchFamilyGames(request(overrides)).pipe(toArray()));

    /** The page, then the count: the order the driver asks IGDB for them. */
    const answerPageAndCount = (games: IgdbGame[], total: number) =>
      igdbService.call.mockReturnValueOnce(of(games)).mockReturnValueOnce(of(total));

    it('streams a RESULT frame per game, then SOURCE_DONE with the total the count answered', async () => {
      answerPageAndCount([DLC_GAME, { ...DLC_GAME, id: 9002 }], 57);

      const sent = await frames();

      expect(sent.map((frame) => frame.status)).toEqual([
        proto.ResultStatus.RESULT_STATUS_RESULT,
        proto.ResultStatus.RESULT_STATUS_RESULT,
        proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      ]);
      expect(sent.map((frame) => frame.game?.externalId)).toEqual(['9001', '9002', undefined]);
      expect(sent[2]).toEqual({
        correlationId: 'c',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: 57,
      });
      expect(igdbService.call).toHaveBeenCalledTimes(2);
    });

    it('answers an offset past the end SOURCE_DONE with the total, and no game', async () => {
      answerPageAndCount([], 57);

      await expect(frames({ offset: 100_000 })).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 57 },
      ]);
    });

    it('answers a family IGDB has no games for SOURCE_DONE with a total of 0', async () => {
      answerPageAndCount([], 0);

      await expect(frames()).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 0 },
      ]);
    });

    it('asks no page of IGDB for a limit of 0, only the count', async () => {
      igdbService.call.mockReturnValueOnce(of(57));

      await expect(frames({ limit: 0 })).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total: 57 },
      ]);
      expect(igdbService.call).toHaveBeenCalledTimes(1);
    });

    // The page and the count are asked together, and nothing is sent until
    // both answer: a page with no total would read as the end of the list.
    it('sends nothing until both the page and the count have answered', async () => {
      const page = new Subject<IgdbGame[]>();
      igdbService.call.mockReturnValueOnce(page).mockReturnValueOnce(of(3));
      const received: proto.GatewaySearchResult[] = [];

      driver.fetchFamilyGames(request()).subscribe((frame) => received.push(frame));
      expect(igdbService.call).toHaveBeenCalledTimes(2);
      expect(received).toEqual([]);

      page.next([DLC_GAME]);
      page.complete();

      expect(received).toHaveLength(2);
    });

    it('answers one ERROR frame, and no game, when the count fails after the page answered', async () => {
      igdbService.call
        .mockReturnValueOnce(of([DLC_GAME]))
        .mockReturnValueOnce(throwError(() => new Error('IGDB unreachable')));

      const sent = await frames();

      expect(sent).toEqual([
        expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR, message: 'IGDB unreachable' }),
      ]);
    });

    it('answers one ERROR frame, and no game, when the page fails', async () => {
      igdbService.call.mockReturnValueOnce(throwError(() => new Error('IGDB unreachable'))).mockReturnValueOnce(of(3));

      const sent = await frames();

      expect(sent).toEqual([
        expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR, message: 'IGDB unreachable' }),
      ]);
    });

    it('stops the other call when one fails, so no work goes on for an answer nobody will read', async () => {
      let pageStopped = false;
      const neverAnswers = new Observable<IgdbGame[]>(() => () => {
        pageStopped = true;
      });
      igdbService.call
        .mockReturnValueOnce(neverAnswers)
        .mockReturnValueOnce(throwError(() => new Error('IGDB unreachable')));

      await frames();

      expect(pageStopped).toBe(true);
    });

    // The id comes from a user's request (#1450).
    it.each(['franchise:abc', '123', 'series:1', 'franchise:0', 'franchise:7 ', ''])(
      'answers ERROR for the malformed family id %p without calling IGDB',
      async (familyExternalId) => {
        const sent = await frames({ familyExternalId });

        expect(sent).toEqual([expect.objectContaining({ status: proto.ResultStatus.RESULT_STATUS_ERROR })]);
        expect(sent[0].message).toMatch(/Invalid IGDB family externalId/);
        expect(igdbService.call).not.toHaveBeenCalled();
      },
    );

    it('propagates the correlationId in every emitted frame', async () => {
      answerPageAndCount([DLC_GAME], 1);

      for (const frame of await frames({ correlationId: 'trace-family' })) {
        expect(frame.correlationId).toBe('trace-family');
      }
    });
  });

  // The search language is a preference, never a filter: a game that doesn't
  // list it is still fetched, and a list holds the same games with it as without
  // it (#1991, #39).
  describe('the search language (#1991)', () => {
    const asks: [string, (searchLanguage?: string) => Promise<unknown>][] = [
      [
        'searchGames',
        (searchLanguage) => firstValueFrom(driver.searchGames({ correlationId: 'c', query: 'Hades', searchLanguage })),
      ],
      [
        'fetchGame',
        (searchLanguage) =>
          firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '1942', searchLanguage })),
      ],
      [
        'fetchGames',
        (searchLanguage) =>
          firstValueFrom(driver.fetchGames({ correlationId: 'c', externalIds: ['1942', '9001'], searchLanguage })),
      ],
      [
        'fetchExpansions',
        (searchLanguage) =>
          firstValueFrom(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '1942', searchLanguage })),
      ],
      [
        'fetchFamilyGames, its page and its count',
        (searchLanguage) =>
          firstValueFrom(
            driver.fetchFamilyGames({
              correlationId: 'c',
              familyExternalId: 'franchise:7',
              limit: 20,
              offset: 0,
              searchLanguage,
            }),
          ),
      ],
    ];

    /** The `where` clauses of every request the driver asked IGDB, in the order it asked. */
    const whereClausesAsked = async (ask: (searchLanguage?: string) => Promise<unknown>, searchLanguage?: string) => {
      igdbService.call.mockReset();
      igdbService.call.mockReturnValueOnce(of([])).mockReturnValueOnce(of(0));
      await ask(searchLanguage);

      const clauses: unknown[][][] = [];
      for (const [request] of igdbService.call.mock.calls) {
        const builder = fakeBuilder();
        await (request as IgdbRequest<unknown>)(builder as never, new AbortController().signal);
        clauses.push(builder.where.mock.calls);
      }

      return clauses;
    };

    it.each(asks)('%s asks IGDB the same where clauses with a language as without one', async (_, ask) => {
      const withoutLanguage = await whereClausesAsked(ask);

      expect(withoutLanguage.length).toBeGreaterThan(0);
      await expect(whereClausesAsked(ask, 'en')).resolves.toEqual(withoutLanguage);
      await expect(whereClausesAsked(ask, 'fr-FR')).resolves.toEqual(withoutLanguage);
    });
  });
});

/** `count` games with consecutive ids from `firstId`, as one page of IGDB's answer. */
function gamesOnPage(firstId: number, count: number): IgdbGame[] {
  return Array.from({ length: count }, (_, i) => ({ ...DLC_GAME, id: 100_000 + firstId + i }));
}

// Fixtures - TODO: more extensive
/** A client that lets a request's query be read back: every call returns it, and the request answers no rows. */
function fakeBuilder() {
  const builder = {
    fields: jest.fn(),
    limit: jest.fn(),
    offset: jest.fn(),
    search: jest.fn(),
    where: jest.fn(),
    sort: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    request: jest.fn().mockResolvedValue({ data: [] }),
  };

  for (const key of ['fields', 'limit', 'offset', 'search', 'where', 'sort'] as const) {
    builder[key].mockReturnValue(builder);
  }

  return builder;
}

const BASE_GAME: IgdbGame = {
  id: 1942,
  name: 'Hades',
  game_type: 0,
  first_release_date: 1577836800,
  total_rating: 91,
  cover: {
    id: 12345,
    url: '//images.igdb.com/igdb/image/upload/t_cover_big/co4rs3.jpg',
  },
  url: 'https://www.igdb.com/games/hades',
  platforms: [],
  genres: [],
  themes: [],
  involved_companies: [],
};

const DLC_GAME: IgdbGame = {
  id: 9001,
  name: 'Hades – Extra Weapons Pack',
  game_type: 1,
  parent_game: 1942,
  platforms: [],
  genres: [],
  themes: [],
  involved_companies: [],
};

const STANDALONE_EXPANSION: IgdbGame = {
  id: 9002,
  name: 'Hades Standalone',
  game_type: 4,
  version_parent: 1942,
  platforms: [],
  genres: [],
  themes: [],
  involved_companies: [],
};
