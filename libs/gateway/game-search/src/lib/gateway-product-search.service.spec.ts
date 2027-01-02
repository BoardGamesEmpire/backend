import {
  ContentFormat,
  ContentType,
  DataGatewayCapability,
  GameType,
  LanguageCodeFormat,
  PlatformType,
  SearchFilterAxis,
} from '@bge/database';
import type {
  CoverageFilter,
  GatewayResolution,
  SearchResolution,
  SearchRoute,
  StoredCoverage,
} from '@bge/gateway-registry';
import { coverageOverlaps, GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { SearchLanguageService } from '@bge/language';
import { DEFAULT_MAX_OFFSET, GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';
import type { CacheMock } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { concat, from, lastValueFrom, of, throwError, toArray } from 'rxjs';
import { hashedKeyPart } from './cache-key';
import { GatewayProductSearchService } from './gateway-product-search.service';

const {
  RESULT_STATUS_RESULT: RESULT,
  RESULT_STATUS_SOURCE_DONE: SOURCE_DONE,
  RESULT_STATUS_ERROR: ERROR,
  RESULT_STATUS_UNAVAILABLE: UNAVAILABLE,
  RESULT_STATUS_RATE_LIMITED: RATE_LIMITED,
} = proto.ResultStatus;

const { PRODUCT_KIND_BOOK: BOOK, PRODUCT_KIND_DECK: DECK, PRODUCT_KIND_ACCESSORY: ACCESSORY } = proto.ProductKind;
const { PLATFORM_TYPE_TABLETOP: TABLETOP } = proto.PlatformType;
const { SearchProducts, FetchProductsForGame, Search } = DataGatewayCapability;

const EVERY_CAPABILITY = Object.values(DataGatewayCapability);

const product = (externalId: string, overrides: Partial<proto.ProductSearchData> = {}): proto.ProductSearchData => ({
  externalId,
  title: externalId,
  kind: BOOK,
  gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
  gameLinks: [],
  versions: [],
  ...overrides,
});

const handbook = product('handbook', { yearPublished: 2014 });
const guide = product('guide', { yearPublished: 2014 });
const manual = product('manual', { yearPublished: 2014 });

/** Covers every kind of game, so a filter never skips it. */
const EVERYTHING: StoredCoverage = {
  coveragePlatformTypes: Object.values(PlatformType),
  coverageContentTypes: Object.values(ContentType),
  coverageGameTypes: Object.values(GameType),
};

interface Registration {
  capabilities: DataGatewayCapability[];
  contentFormat: ContentFormat | null;
  coverage: StoredCoverage;
  driver: DataGatewayDriver;
  filterableAxes: SearchFilterAxis[];
}

/**
 * Stands in for GatewayRegistryService with the calls the service makes,
 * typed against the real ones, and judging coverage by the real rule. It
 * refuses a capability the DataGateway doesn't declare, as the real one does.
 */
class FakeRegistry implements Pick<
  GatewayRegistryService,
  'resolveWithFormats' | 'resolveSearch' | 'routableGatewayIds' | 'searchRoute'
> {
  private readonly registrations = new Map<string, Registration>();

  register(gatewayId: string, driver: DataGatewayDriver, overrides: Partial<Registration> = {}): this {
    this.registrations.set(gatewayId, {
      driver,
      capabilities: EVERY_CAPABILITY,
      coverage: EVERYTHING,
      filterableAxes: [],
      contentFormat: ContentFormat.PlainText,
      ...overrides,
    });
    return this;
  }

  async routableGatewayIds(capability: DataGatewayCapability, filter: CoverageFilter = {}): Promise<string[]> {
    return [...this.registrations]
      .filter(
        ([, { capabilities, coverage }]) => capabilities.includes(capability) && coverageOverlaps(coverage, filter),
      )
      .map(([id]) => id);
  }

  async searchRoute(gatewayId: string, filter: CoverageFilter, capability = Search): Promise<SearchRoute> {
    const registration = this.registrations.get(gatewayId);
    if (!registration?.capabilities.includes(capability)) {
      return { routable: false };
    }

    const { driver, coverage, filterableAxes, contentFormat } = registration;

    return {
      routable: true,
      covers: coverageOverlaps(coverage, filter),
      filterableAxes,
      contentFormat,
      languageFormats: BY_TAG,
      upstream: null,
      driver: async () => driver,
    };
  }

  async resolveWithFormats(gatewayId: string, capability: DataGatewayCapability): Promise<GatewayResolution> {
    const { driver, filterableAxes, contentFormat } = this.routed(gatewayId, capability);

    return { driver, filterableAxes, contentFormat, languageFormats: BY_TAG, upstream: null };
  }

  async resolveSearch(
    gatewayId: string,
    filter: CoverageFilter,
    capability = Search,
  ): Promise<SearchResolution | null> {
    const { coverage } = this.routed(gatewayId, capability);

    return coverageOverlaps(coverage, filter) ? this.resolveWithFormats(gatewayId, capability) : null;
  }

  private routed(gatewayId: string, capability: DataGatewayCapability): Registration {
    const registration = this.registrations.get(gatewayId);
    if (!registration) {
      throw new Error(`No connection established for DataGateway ${gatewayId}.`);
    }

    if (!registration.capabilities.includes(capability)) {
      throw new GatewayRoutingRefusedError(gatewayId, 'not_declared', capability);
    }

    return registration;
  }
}

const BY_TAG = {
  acceptedLanguageCodeFormats: [LanguageCodeFormat.IetfBcp47],
  passthroughSearchLanguage: null,
};

/** A DataGateway's product lists answering exactly these frames, whatever is asked. */
const scriptedDriver = (frames: proto.GatewayProductResult[]) =>
  Object.assign(new InMemoryGatewayDriver(), {
    searchProducts: jest.fn(() => from(frames)),
    fetchProductsForGame: jest.fn(() => from(frames)),
  });

const row = (value: proto.ProductSearchData): proto.GatewayProductResult => ({
  correlationId: 'corr-1',
  status: RESULT,
  product: value,
  filteredAfterPaging: false,
});

const done = (total?: number): proto.GatewayProductResult => ({
  correlationId: 'corr-1',
  status: SOURCE_DONE,
  filteredAfterPaging: false,
  ...(total !== undefined && { total }),
});

/** The frames the service sends for DataGateway `bgg`. */
const sent = (value: proto.ProductSearchData, gatewayId = 'bgg'): proto.SearchProductResult => ({
  correlationId: 'corr-1',
  gatewayId,
  status: RESULT,
  product: value,
});

const ended = (hasMore: boolean, total?: number, gatewayId = 'bgg'): proto.SearchProductResult => ({
  correlationId: 'corr-1',
  gatewayId,
  status: SOURCE_DONE,
  hasMore,
  ...(total !== undefined && { total }),
});

const noFilter: proto.SearchFilter = { platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [] };

const searchRequest = (
  overrides: Partial<proto.CoordinatorSearchProductsRequest> = {},
): proto.CoordinatorSearchProductsRequest => ({
  correlationId: 'corr-1',
  query: 'handbook',
  gatewayIds: ['bgg'],
  limit: 20,
  offset: 0,
  productKinds: [],
  ...overrides,
});

const forGameRequest = (
  overrides: Partial<proto.CoordinatorFetchProductsForGameRequest> = {},
): proto.CoordinatorFetchProductsForGameRequest => ({
  correlationId: 'corr-1',
  gatewayId: 'bgg',
  gameExternalId: '13',
  limit: 20,
  offset: 0,
  productKinds: [],
  ...overrides,
});

const collect = <T>(stream: Observable<T>): Promise<T[]> => lastValueFrom(stream.pipe(toArray()));

/** A DataGateway's words about a failure, quoting what it was asked. */
const QUOTING_MESSAGE = 'upstream refused q=sekret-search';

/** Silences every log level and returns what was written to them, as one string. */
const spyOnLogs = (): (() => string) => {
  const spies = (['debug', 'log', 'warn', 'error'] as const).map((level) =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
  );

  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
};

describe('GatewayProductSearchService (#1574)', () => {
  let service: GatewayProductSearchService;
  let cache: CacheMock;
  let registry: FakeRegistry;
  let translate: jest.MockedFunction<SearchLanguageService['translate']>;

  afterEach(() => jest.restoreAllMocks());

  beforeEach(async () => {
    registry = new FakeRegistry();
    translate = jest.fn<ReturnType<SearchLanguageService['translate']>, Parameters<SearchLanguageService['translate']>>(
      async (_gatewayId, searchLanguage) => searchLanguage,
    );

    const ctx = await createTestingModuleWithDb({
      providers: [
        GatewayProductSearchService,
        { provide: GatewayRegistryService, useValue: registry },
        { provide: SearchLanguageService, useValue: { translate } },
      ],
    });

    service = ctx.module.get(GatewayProductSearchService);
    cache = ctx.cache;

    const store = new Map<string, unknown>();
    cache.get.mockImplementation((async (key: string) => store.get(key)) as never);
    cache.set.mockImplementation((async (key: string, value: unknown) => {
      store.set(key, value);
      return value;
    }) as never);
  });

  /** Both lists, each asked for one page of DataGateway `bgg`. */
  const lists = [
    {
      list: 'a product search',
      method: 'searchProducts' as const,
      ask: (overrides: Partial<proto.CoordinatorSearchProductsRequest> = {}) =>
        collect(service.searchProducts(searchRequest(overrides))),
    },
    {
      list: 'a game’s products',
      method: 'fetchProductsForGame' as const,
      ask: (overrides: Partial<proto.CoordinatorFetchProductsForGameRequest> = {}) =>
        collect(service.fetchProductsForGame(forGameRequest(overrides))),
    },
  ];

  /** A driver that lists these products, for a search and for game 13. */
  const listing = (
    products: proto.ProductSearchData[],
    fixtures: ConstructorParameters<typeof InMemoryGatewayDriver>[0] = {},
  ) =>
    new InMemoryGatewayDriver({
      productSearchResults: products,
      productsByGameExternalId: { '13': products },
      ...fixtures,
    });

  describe('which DataGateways are asked', () => {
    it('asks only DataGateways declaring the capability', async () => {
      const games = listing([guide]);
      const askedGames = jest.spyOn(games, 'searchProducts');
      registry
        .register('games', games, { capabilities: [Search] })
        .register('bgg', listing([handbook]), { capabilities: [SearchProducts] });

      const results = await collect(service.searchProducts(searchRequest({ gatewayIds: [] })));

      expect(results).toEqual([sent(handbook), ended(false, 1)]);
      expect(askedGames).not.toHaveBeenCalled();
    });

    it('answers UNAVAILABLE, saying why, for a named DataGateway without SearchProducts', async () => {
      registry.register('bgg', listing([handbook]), { capabilities: [Search] });

      await expect(collect(service.searchProducts(searchRequest()))).resolves.toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: new GatewayRoutingRefusedError('bgg', 'not_declared', SearchProducts).message,
        },
      ]);
    });

    it('answers UNAVAILABLE for a DataGateway without FetchProductsForGame', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, 'fetchProductsForGame');
      registry.register('bgg', driver, { capabilities: [SearchProducts] });

      await expect(collect(service.fetchProductsForGame(forGameRequest()))).resolves.toEqual([
        expect.objectContaining({
          status: UNAVAILABLE,
          message: new GatewayRoutingRefusedError('bgg', 'not_declared', FetchProductsForGame).message,
        }),
      ]);
      expect(asked).not.toHaveBeenCalled();
    });

    it('answers UNAVAILABLE rather than cached rows once a DataGateway may no longer list a game’s products', async () => {
      const driver = listing([handbook]);
      registry.register('bgg', driver);
      await collect(service.fetchProductsForGame(forGameRequest()));
      registry.register('bgg', driver, { capabilities: [SearchProducts] });

      await expect(collect(service.fetchProductsForGame(forGameRequest()))).resolves.toEqual([
        expect.objectContaining({ status: UNAVAILABLE }),
      ]);
    });

    it('answers one whose coverage misses the filter as ended, without asking it', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, 'searchProducts');
      registry.register('bgg', driver, {
        coverage: { ...EVERYTHING, coveragePlatformTypes: [PlatformType.Console] },
      });

      const results = await collect(
        service.searchProducts(searchRequest({ filter: { ...noFilter, platformTypes: [TABLETOP] } })),
      );

      expect(results).toEqual([ended(false)]);
      expect(asked).not.toHaveBeenCalled();
    });

    // Products have no content type, so a filter naming one says nothing about
    // what a DataGateway's products could match.
    it.each([
      ['named', ['bgg']],
      ['untargeted', []],
    ])('asks a %s DataGateway whose coverage misses only a filter products don’t have', async (_label, gatewayIds) => {
      registry.register('bgg', listing([handbook]), { coverage: { ...EVERYTHING, coverageContentTypes: [] } });

      const results = await collect(
        service.searchProducts(
          searchRequest({
            gatewayIds,
            filter: {
              ...noFilter,
              contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME],
              playerCount: { min: 4 },
            },
          }),
        ),
      );

      expect(results).toEqual([sent(handbook), ended(false, 1)]);
    });

    it('asks a repeated DataGateway once, and ignores a blank one', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, 'searchProducts');
      registry.register('bgg', driver);

      await collect(service.searchProducts(searchRequest({ gatewayIds: ['bgg', '', 'bgg'] })));

      expect(asked).toHaveBeenCalledTimes(1);
    });

    it('refuses more DataGateways than a search may name, asking none', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, 'searchProducts');
      registry.register('bgg', driver);
      const gatewayIds = ['bgg', ...Array.from({ length: GAME_SEARCH_MAX_GATEWAY_IDS }, (_, index) => `g${index}`)];

      const results = await collect(service.searchProducts(searchRequest({ gatewayIds })));

      expect(results).toEqual([expect.objectContaining({ gatewayId: '', status: ERROR })]);
      expect(asked).not.toHaveBeenCalled();
    });
  });

  describe.each(lists)('$list', ({ method, ask }) => {
    it.each([
      ['a limit of 101', { limit: 101 }],
      ['a limit of 0', { limit: 0 }],
      ['no limit', { limit: undefined as unknown as number }],
      ['an offset past the ceiling', { offset: DEFAULT_MAX_OFFSET + 1 }],
      ['a negative offset', { offset: -1 }],
    ])('refuses %s without asking', async (_label, page) => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver);

      await expect(ask(page)).resolves.toEqual([expect.objectContaining({ status: ERROR })]);
      expect(asked).not.toHaveBeenCalled();
    });

    it('takes a limit of 100 and the ceiling offset, and reads an offset left out as 0', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver);

      await ask({ limit: 100, offset: DEFAULT_MAX_OFFSET });
      await ask({ offset: undefined as unknown as number });

      expect(asked.mock.calls.map(([request]) => [request.limit, request.offset])).toEqual([
        [100, DEFAULT_MAX_OFFSET],
        [20, 0],
      ]);
    });

    it('sends the page, the language, the filter on the axes the DataGateway declares and the kinds, as live traffic', async () => {
      const driver = listing([]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver, { filterableAxes: [SearchFilterAxis.PublishYear] });
      translate.mockResolvedValue('german');

      await ask({
        limit: 5,
        offset: 10,
        searchLanguage: 'de',
        filter: { ...noFilter, platformTypes: [TABLETOP], publishYear: { min: 2000 } },
        productKinds: [DECK, BOOK, DECK],
      });

      expect(asked).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: 'corr-1',
          limit: 5,
          offset: 10,
          searchLanguage: 'german',
          filter: {
            platformTypes: [],
            contentTypes: [],
            gameTypes: [],
            excludedGameTypes: [],
            publishYear: { min: 2000 },
          },
          productKinds: [BOOK, DECK],
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
        }),
      );
    });

    it('says there is more while the total runs past the page, and not once it doesn’t', async () => {
      registry.register('bgg', listing([handbook, guide, manual]));

      await expect(ask({ limit: 2 })).resolves.toEqual([sent(handbook), sent(guide), ended(true, 3)]);
      await expect(ask({ limit: 2, offset: 1 })).resolves.toEqual([sent(guide), sent(manual), ended(false, 3)]);
    });

    // The DataGateway paged before anything was filtered, so the server's own
    // count of what's left says nothing about whether the list has ended.
    it('drops rows of the wrong kind and keeps has_more true', async () => {
      const driver = scriptedDriver([row(handbook), row(guide), done(3)]);
      registry.register('bgg', driver);
      const request = { limit: 2, productKinds: [ACCESSORY] };

      await expect(ask(request)).resolves.toEqual([ended(true, 3)]);
      // The replay drops them too.
      await expect(ask(request)).resolves.toEqual([ended(true, 3)]);
      expect(driver[method]).toHaveBeenCalledTimes(1);
    });

    it('ends a list without total on an empty page', async () => {
      registry.register('bgg', scriptedDriver([row(handbook), done()]));
      await expect(ask()).resolves.toEqual([sent(handbook), ended(true)]);

      registry.register('bgg', scriptedDriver([done()]));
      await expect(ask({ offset: 20 })).resolves.toEqual([ended(false)]);
    });

    it('counts a row the server filtered out as received, when there is no total', async () => {
      registry.register('bgg', scriptedDriver([row(handbook), done()]));

      await expect(ask({ productKinds: [ACCESSORY] })).resolves.toEqual([ended(true)]);
    });

    it('replays the cache with the same has_more and total', async () => {
      const driver = listing([handbook, guide, manual]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver);

      const live = await ask({ limit: 2 });
      const replayed = await ask({ limit: 2 });

      expect(replayed).toEqual([sent(handbook), sent(guide), ended(true, 3)]);
      expect(replayed).toEqual(live);
      expect(asked).toHaveBeenCalledTimes(1);
    });

    // A DataGateway that declares no publish-year axis is asked the same thing
    // either way, so the two searches share one cache entry.
    it.each([
      ['a total', 3],
      ['no total', undefined],
    ])('filters a replayed page to nothing and keeps has_more true, with %s', async (_label, total) => {
      const driver = scriptedDriver([row(handbook), row(guide), done(total)]);
      registry.register('bgg', driver);
      await ask({ limit: 2 });

      const replayed = await ask({ limit: 2, filter: { ...noFilter, publishYear: { max: 1990 } } });

      expect(replayed).toEqual([ended(true, total)]);
      expect(driver[method]).toHaveBeenCalledTimes(1);
    });

    it('keys the cache by product kinds', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver);

      await ask({ productKinds: [BOOK] });
      await ask({ productKinds: [DECK] });
      await ask({ productKinds: [BOOK, DECK] });
      await ask({ productKinds: [DECK, BOOK] });

      expect(asked).toHaveBeenCalledTimes(3);
    });

    it('keys the cache by the page and the language the DataGateway is sent', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, method);
      registry.register('bgg', driver);

      await ask();
      await ask({ limit: 10 });
      await ask({ offset: 1 });
      await ask({ searchLanguage: 'de' });

      expect(asked).toHaveBeenCalledTimes(4);
    });

    it.each([
      [
        'a rate limit',
        scriptedDriver([
          { correlationId: 'corr-1', status: RATE_LIMITED, retryAfterMs: 5, filteredAfterPaging: false },
        ]),
      ],
      [
        'an error frame',
        scriptedDriver([row(handbook), { correlationId: 'corr-1', status: ERROR, filteredAfterPaging: false }]),
      ],
      [
        'a rate limit then SOURCE_DONE',
        scriptedDriver([{ correlationId: 'corr-1', status: RATE_LIMITED, filteredAfterPaging: false }, done()]),
      ],
    ])('caches nothing after %s', async (_label, driver) => {
      registry.register('bgg', driver);
      driver[method].mockClear();

      await ask();
      await ask();

      expect(driver[method]).toHaveBeenCalledTimes(2);
      expect(cache.set).not.toHaveBeenCalled();
    });

    // Only has_more false ends a list, and a list the DataGateway couldn't
    // answer in full hasn't said it ended.
    it.each([
      ['a rate limit', RATE_LIMITED],
      ['an error', ERROR],
      ['an unavailable upstream', UNAVAILABLE],
    ])('doesn’t end a list at a SOURCE_DONE that follows %s', async (_label, status) => {
      registry.register(
        'bgg',
        scriptedDriver([{ correlationId: 'corr-1', status, filteredAfterPaging: false }, done()]),
      );

      await expect(ask()).resolves.toEqual([{ correlationId: 'corr-1', gatewayId: 'bgg', status }, ended(true)]);
    });

    it('goes by the total of a partial list that sent one', async () => {
      registry.register(
        'bgg',
        scriptedDriver([{ correlationId: 'corr-1', status: ERROR, filteredAfterPaging: false }, done(3)]),
      );

      await expect(ask()).resolves.toEqual([expect.objectContaining({ status: ERROR }), ended(false, 3)]);
    });

    // A DataGateway's words can quote what it was asked, so a log line names
    // only the status or the kind of failure (#876).
    it.each([
      [
        'an ERROR frame',
        () =>
          scriptedDriver([
            { correlationId: 'corr-1', status: ERROR, message: QUOTING_MESSAGE, filteredAfterPaging: false },
          ]),
      ],
      [
        'a rate limit',
        () =>
          scriptedDriver([
            { correlationId: 'corr-1', status: RATE_LIMITED, message: QUOTING_MESSAGE, filteredAfterPaging: false },
          ]),
      ],
      [
        'a stream error',
        () => {
          const failing = () => throwError(() => new Error(QUOTING_MESSAGE));
          return Object.assign(new InMemoryGatewayDriver(), { searchProducts: failing, fetchProductsForGame: failing });
        },
      ],
    ])('relays the message of %s and logs none of it', async (_label, driver) => {
      const logged = spyOnLogs();
      registry.register('bgg', driver());

      const [frame] = await ask({ query: 'sekret-search' });

      expect(frame?.message).toBe(QUOTING_MESSAGE);
      expect(logged()).toContain('DataGateway bgg');
      expect(logged()).not.toContain('sekret-search');
    });

    it('logs none of the message of a DataGateway that can’t be connected', async () => {
      const logged = spyOnLogs();
      registry.register('bgg', listing([handbook]));
      const refused = () => Promise.reject(new Error(QUOTING_MESSAGE));
      jest.spyOn(registry, 'resolveWithFormats').mockImplementation(refused);
      jest.spyOn(registry, 'searchRoute').mockResolvedValue({
        routable: true,
        covers: true,
        filterableAxes: [],
        contentFormat: null,
        languageFormats: BY_TAG,
        upstream: null,
        driver: refused,
      });

      await expect(ask({ query: 'sekret-search' })).resolves.toEqual([
        expect.objectContaining({ status: UNAVAILABLE, message: 'DataGateway bgg is not connected' }),
      ]);
      expect(logged()).toContain('DataGateway bgg');
      expect(logged()).not.toContain('sekret-search');
    });

    it('skips a RESULT that carries no product', async () => {
      const empty: proto.GatewayProductResult = { correlationId: 'corr-1', status: RESULT, filteredAfterPaging: false };
      registry.register('bgg', scriptedDriver([empty, row(handbook), done(2)]));

      await expect(ask()).resolves.toEqual([sent(handbook), ended(false, 2)]);
    });

    // An empty string sent over gRPC arrives as no field at all, and the API
    // can look up no product by it. It still counts as sent.
    it.each([
      ['a missing', undefined],
      ['an empty', ''],
    ])(
      'leaves out a product with %s external ID, live and replayed, and keeps the rest',
      async (_label, externalId) => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const nameless = { ...guide, externalId: externalId as string };
        registry.register('bgg', scriptedDriver([row(nameless), row(handbook), done()]));

        await expect(ask()).resolves.toEqual([sent(handbook), ended(true)]);
        await expect(ask()).resolves.toEqual([sent(handbook), ended(true)]);

        registry.register('igdb', scriptedDriver([row(nameless), done()]));
        await expect(collect(service.searchProducts(searchRequest({ gatewayIds: ['igdb'] })))).resolves.toEqual([
          ended(true, undefined, 'igdb'),
        ]);
        expect(warn).toHaveBeenCalledWith('DataGateway bgg sent a product with no external ID, which was left out');
      },
    );

    it('answers ERROR for a status it doesn’t know, and keeps the list partial', async () => {
      const unknown: proto.GatewayProductResult = {
        correlationId: 'corr-1',
        status: 99 as unknown as proto.ResultStatus,
        filteredAfterPaging: false,
      };
      registry.register('bgg', scriptedDriver([unknown, row(handbook), done()]));

      await expect(ask()).resolves.toEqual([
        { correlationId: 'corr-1', gatewayId: 'bgg', status: ERROR, message: 'Unknown status 99' },
        sent(handbook),
        ended(true),
      ]);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('answers though the list can’t be written to the cache', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      registry.register('bgg', listing([handbook]));
      cache.set.mockRejectedValue(new Error('cache down'));

      await expect(ask()).resolves.toEqual([sent(handbook), ended(false, 1)]);
      await new Promise((settle) => setImmediate(settle));
      expect(warn).toHaveBeenCalledWith('Product list cache write failed for DataGateway bgg: cache down');
    });

    it('relays a rate limit with when to retry', async () => {
      registry.register('bgg', listing([handbook], { throttledStreamRetryAfterMs: 2000 }));

      const [first] = await ask();

      expect(first).toEqual(expect.objectContaining({ gatewayId: 'bgg', status: RATE_LIMITED, retryAfterMs: 2000 }));
    });

    // Every list ends in a final frame, so one that just stops isn't whole. A
    // search naming no DataGateway would otherwise leave it out unsaid (#1574).
    it.each([
      ['nothing', [], []],
      ['only products', [row(handbook)], [sent(handbook)]],
    ])('answers UNAVAILABLE for a stream that ends having sent %s', async (_label, frames, relayed) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      registry.register('bgg', scriptedDriver(frames));

      await expect(ask()).resolves.toEqual([
        ...relayed,
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: 'DataGateway bgg ended its answer without finishing it',
        },
      ]);
      expect(warn).toHaveBeenCalledWith('DataGateway bgg ended its answer with no final frame');
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('answers ERROR when the stream fails partway', async () => {
      const failing = () =>
        concat(
          of(row(handbook)),
          throwError(() => new Error('upstream fell over')),
        );
      registry.register('bgg', Object.assign(new InMemoryGatewayDriver(), { [method]: failing }));

      await expect(ask()).resolves.toEqual([
        sent(handbook),
        { correlationId: 'corr-1', gatewayId: 'bgg', status: ERROR, message: 'upstream fell over' },
      ]);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it.each([
      ['past the total', [done(3)], 4],
      ['at the total', [done(3)], 3],
      ['empty with no total', [done()], 4],
    ])('doesn’t cache a page %s', async (_label, frames, offset) => {
      registry.register('bgg', scriptedDriver(frames));

      await ask({ offset });

      expect(cache.set).not.toHaveBeenCalled();
    });

    it.each([
      ['an empty first page', [done(0)], 0],
      ['an empty page before the total', [done(30)], 20],
    ])('caches %s for 5 minutes', async (_label, frames, offset) => {
      registry.register('bgg', scriptedDriver(frames));

      await ask({ offset });

      expect(cache.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 5 * 60 * 1000);
    });

    it('reads the DataGateway live when the cache can’t be read', async () => {
      registry.register('bgg', listing([handbook]));
      cache.get.mockRejectedValue(new Error('redis down'));

      await expect(ask()).resolves.toEqual([sent(handbook), ended(false, 1)]);
    });

    it('sends summaries as Markdown, live and replayed', async () => {
      const described = product('described', { summary: '<p>A <em>fine</em> book</p>' });
      registry.register('bgg', listing([described]), { contentFormat: ContentFormat.Html });

      const [live] = await ask();
      const [replayed] = await ask();

      expect(live?.product?.summary).toBe('A *fine* book');
      expect(replayed?.product?.summary).toBe('A *fine* book');
    });
  });

  // The route says nothing of a DataGateway that may not search, and a failed
  // read says nothing at all: the gateway registry is asked to resolve it.
  describe.each([
    ['answers unroutable', () => Promise.resolve<SearchRoute>({ routable: false })],
    ['can’t be read', () => Promise.reject(new Error('database down'))],
  ])('a search whose route %s', (_label, read) => {
    let resolved: jest.SpyInstance;

    beforeEach(() => {
      jest.spyOn(registry, 'searchRoute').mockImplementation(read);
      resolved = jest.spyOn(registry, 'resolveSearch');
    });

    it('resolves the DataGateway for a product search and sends its rows, reading no cache', async () => {
      registry.register('bgg', listing([handbook]));

      await expect(collect(service.searchProducts(searchRequest()))).resolves.toEqual([
        sent(handbook),
        ended(false, 1),
      ]);
      expect(resolved).toHaveBeenCalledWith('bgg', expect.anything(), SearchProducts);
      expect(cache.get).not.toHaveBeenCalled();
    });

    it('ends one whose coverage misses the filter, without asking it', async () => {
      const driver = listing([handbook]);
      const asked = jest.spyOn(driver, 'searchProducts');
      registry.register('bgg', driver, {
        coverage: { ...EVERYTHING, coveragePlatformTypes: [PlatformType.Console] },
      });

      await expect(
        collect(service.searchProducts(searchRequest({ filter: { ...noFilter, platformTypes: [TABLETOP] } }))),
      ).resolves.toEqual([ended(false)]);
      expect(resolved).toHaveBeenCalledWith('bgg', expect.anything(), SearchProducts);
      expect(asked).not.toHaveBeenCalled();
    });
  });

  it('keys a search by its query and a game’s products by the game, both hashed', async () => {
    registry.register('bgg', listing([handbook]));

    await collect(service.searchProducts(searchRequest()));
    await collect(service.fetchProductsForGame(forGameRequest()));

    const [searchKey, gameKey] = cache.set.mock.calls.map(([key]) => String(key));
    expect(searchKey).toMatch(new RegExp(`^bge:product-search:bgg:${hashedKeyPart('handbook')}:`));
    expect(gameKey).toMatch(new RegExp(`^bge:game-products:bgg:${hashedKeyPart('13')}:`));
  });

  it('leaves the search text out of its log lines, live and replayed (#876)', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    try {
      registry.register('bgg', listing([handbook]));
      const request = searchRequest({ query: 'sekret-search' });

      await collect(service.searchProducts(request));
      await collect(service.searchProducts(request));

      expect(debug).toHaveBeenCalledWith('Received product search request for DataGateways [bgg]');
      expect(JSON.stringify(debug.mock.calls)).not.toContain('sekret-search');
    } finally {
      debug.mockRestore();
    }
  });
});
