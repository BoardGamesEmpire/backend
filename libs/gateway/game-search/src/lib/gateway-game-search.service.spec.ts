import {
  ContentFormat,
  ContentType,
  DataGatewayCapability,
  GameType,
  LanguageCodeFormat,
  PlatformType,
  SearchFilterAxis,
  Upstream,
} from '@bge/database';
import type {
  CoverageFilter,
  GatewayResolution,
  SearchResolution,
  SearchRoute,
  StoredCoverage,
} from '@bge/gateway-registry';
import { coverageOverlaps, GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { SearchLanguageFormats } from '@bge/language';
import { SearchLanguageService } from '@bge/language';
import { GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';
import type { CacheMock, MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Observable } from 'rxjs';
import { concat, from, lastValueFrom, of, throwError, toArray } from 'rxjs';
import { hashedKeyPart } from './cache-key';
import { GatewayGameSearchService } from './gateway-game-search.service';

const {
  RESULT_STATUS_RESULT: RESULT,
  RESULT_STATUS_SOURCE_DONE: SOURCE_DONE,
  RESULT_STATUS_ERROR: ERROR,
  RESULT_STATUS_NOT_FOUND: NOT_FOUND,
  RESULT_STATUS_UNAVAILABLE: UNAVAILABLE,
  RESULT_STATUS_RATE_LIMITED: RATE_LIMITED,
  RESULT_STATUS_UNFILTERABLE: UNFILTERABLE,
  RESULT_STATUS_UNSPECIFIED: UNSPECIFIED,
} = proto.ResultStatus;

const searchHit = (externalId: string, title: string): proto.GameSearchData => ({
  externalId,
  title,
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  availablePlatforms: [],
  availableReleases: [],
  baseGameExternalIds: [],
  crossReferences: [],
});

const catan = searchHit('13', 'Catan');
const brass = searchHit('224517', 'Brass: Birmingham');
const halo = searchHit('740', 'Halo: Combat Evolved');

const { PLATFORM_TYPE_TABLETOP: TABLETOP, PLATFORM_TYPE_PC: PC } = proto.PlatformType;
const { CONTENT_TYPE_BASE_GAME: BASE_GAME, CONTENT_TYPE_EXPANSION: EXPANSION } = proto.ContentType;

/** A search hit on a single platform of `platformType`. */
const hitOn = (
  externalId: string,
  contentType: proto.ContentType,
  platformType: proto.PlatformType,
): proto.GameSearchData => ({
  ...searchHit(externalId, externalId),
  contentType,
  availablePlatforms: [{ externalId: platformType, name: platformType, platformType }],
});

const tabletopCatan = hitOn('catan', BASE_GAME, TABLETOP);
const seafarers = hitOn('seafarers', EXPANSION, TABLETOP);
const catanOnPc = hitOn('catan-pc', BASE_GAME, PC);

/** A hit whose content type its DataGateway couldn't tell, on no platform it named. */
const unclassified: proto.GameSearchData = {
  ...searchHit('unclassified', 'Unclassified'),
  contentType: proto.ContentType.CONTENT_TYPE_UNSPECIFIED,
};

interface ScriptedStreams {
  fetchExpansions?: proto.GatewaySearchResult[];
  fetchFamilyGames?: proto.GatewaySearchResult[];
  searchGames?: proto.GatewaySearchResult[];
}

/** A driver whose streams are exactly the given frames, for statuses the fixture-backed driver never produces. */
const scriptedDriver = ({
  searchGames = [],
  fetchExpansions = [],
  fetchFamilyGames = [],
}: ScriptedStreams): DataGatewayDriver =>
  Object.assign(new InMemoryGatewayDriver(), {
    searchGames: () => from(searchGames),
    fetchExpansions: () => from(fetchExpansions),
    fetchFamilyGames: () => from(fetchFamilyGames),
  });

const EVERY_CAPABILITY = Object.values(DataGatewayCapability);

/** Covers every kind of game, so a filter never skips it. */
const EVERYTHING: StoredCoverage = {
  coveragePlatformTypes: Object.values(PlatformType),
  coverageContentTypes: Object.values(ContentType),
  coverageGameTypes: Object.values(GameType),
};

const TABLETOP_GAMES: StoredCoverage = {
  coveragePlatformTypes: [PlatformType.Tabletop],
  coverageContentTypes: [ContentType.BaseGame, ContentType.Expansion],
  coverageGameTypes: [],
};

const VIDEO_GAMES: StoredCoverage = {
  coveragePlatformTypes: [PlatformType.Console, PlatformType.PC],
  coverageContentTypes: [ContentType.BaseGame, ContentType.DLC],
  coverageGameTypes: [],
};

const BY_NAME: SearchLanguageFormats = {
  acceptedLanguageCodeFormats: [LanguageCodeFormat.Name],
  passthroughSearchLanguage: null,
};

const BY_TAG: SearchLanguageFormats = {
  acceptedLanguageCodeFormats: [LanguageCodeFormat.IetfBcp47],
  passthroughSearchLanguage: null,
};

interface Registration {
  capabilities: DataGatewayCapability[];
  contentFormat: ContentFormat | null;
  coverage: StoredCoverage;
  driver: DataGatewayDriver;
  filterableAxes: SearchFilterAxis[];
  languageFormats: SearchLanguageFormats;
  upstream: Upstream | null;
}

/**
 * Stands in for GatewayRegistryService with the calls the service makes,
 * typed against the real ones so the two cannot drift apart, and judging
 * coverage by the real rule. Like the real gateway registry, `resolve` and
 * `resolveSearch` reject for a DataGateway it cannot produce a driver for,
 * and refuse a capability the DataGateway may not serve before reading its
 * coverage; only registered DataGateways count as connected. `resolved`
 * lists each DataGateway whose driver was taken, however it was.
 */
class FakeRegistry implements Pick<
  GatewayRegistryService,
  'resolve' | 'resolveWithFormats' | 'resolveSearch' | 'routableGatewayIds' | 'searchRoute'
> {
  readonly resolved: string[] = [];
  private readonly drivers = new Map<string, Registration>();

  /**
   * Connects a DataGateway that may serve `capabilities`, every one unless
   * given, and that covers every kind of game, narrows by no axis, reads
   * language tags, sends plain text and has no upstream, unless its answers
   * say otherwise.
   */
  register(
    gatewayId: string,
    driver: DataGatewayDriver,
    capabilities = EVERY_CAPABILITY,
    answers: Partial<Omit<Registration, 'capabilities' | 'driver'>> = {},
  ): this {
    this.drivers.set(gatewayId, {
      driver,
      capabilities,
      coverage: EVERYTHING,
      filterableAxes: [],
      contentFormat: ContentFormat.PlainText,
      languageFormats: BY_TAG,
      upstream: null,
      ...answers,
    });
    return this;
  }

  async routableGatewayIds(capability: DataGatewayCapability, filter: CoverageFilter = {}): Promise<string[]> {
    return [...this.drivers]
      .filter(
        ([, { capabilities, coverage }]) => capabilities.includes(capability) && coverageOverlaps(coverage, filter),
      )
      .map(([id]) => id);
  }

  async searchRoute(gatewayId: string, filter: CoverageFilter): Promise<SearchRoute> {
    const connected = this.drivers.get(gatewayId);
    if (!connected?.capabilities.includes(DataGatewayCapability.Search)) {
      return { routable: false };
    }

    return {
      routable: true,
      covers: coverageOverlaps(connected.coverage, filter),
      filterableAxes: connected.filterableAxes,
      contentFormat: connected.contentFormat,
      languageFormats: connected.languageFormats,
      upstream: connected.upstream,
      driver: async () => {
        this.resolved.push(gatewayId);
        return connected.driver;
      },
    };
  }

  async resolve(gatewayId: string, capability: DataGatewayCapability): Promise<DataGatewayDriver> {
    return this.routed(gatewayId, capability).driver;
  }

  async resolveWithFormats(gatewayId: string, capability: DataGatewayCapability): Promise<GatewayResolution> {
    const { driver, filterableAxes, contentFormat, languageFormats, upstream } = this.routed(gatewayId, capability);

    return { driver, filterableAxes, contentFormat, languageFormats, upstream };
  }

  async resolveSearch(gatewayId: string, filter: CoverageFilter): Promise<SearchResolution | null> {
    const { coverage, driver, filterableAxes, contentFormat, languageFormats, upstream } = this.routed(
      gatewayId,
      DataGatewayCapability.Search,
    );

    return coverageOverlaps(coverage, filter)
      ? { driver, filterableAxes, contentFormat, languageFormats, upstream }
      : null;
  }

  private routed(gatewayId: string, capability: DataGatewayCapability): Registration {
    this.resolved.push(gatewayId);

    const connected = this.drivers.get(gatewayId);
    if (!connected) {
      throw new Error(`No connection established for gateway ${gatewayId}.`);
    }

    if (!connected.capabilities.includes(capability)) {
      throw new GatewayRoutingRefusedError(gatewayId, 'not_declared', capability);
    }

    return connected;
  }
}

/** The dedup lookup's argument: a GameSource by its (gateway, external id) key. */
interface SourceLookup {
  where: { gatewayId_externalId: { externalId: string; gatewayId: string } };
}

/** The match's argument: the live games with a DataGateway link that fits (#927). */
interface LinksLookup {
  where: Record<string, unknown>;
}

const collect = <T>(stream: Observable<T>): Promise<T[]> => lastValueFrom(stream.pipe(toArray()));

const searchRequest = (overrides: Partial<proto.SearchGamesRequest> = {}): proto.SearchGamesRequest => ({
  correlationId: 'corr-1',
  query: 'catan',
  gatewayIds: [],
  ...overrides,
});

describe('GatewayGameSearchService', () => {
  let service: GatewayGameSearchService;
  let db: MockDatabaseService;
  let cache: CacheMock;
  let registry: FakeRegistry;

  /** Sends every language as it came, unless a test translates it. */
  let translate: jest.MockedFunction<SearchLanguageService['translate']>;

  /** Games already imported, keyed `${gatewayId}:${externalId}` → local Game.id. */
  let imported: Map<string, string>;

  beforeEach(async () => {
    registry = new FakeRegistry();
    imported = new Map();
    translate = jest.fn<ReturnType<SearchLanguageService['translate']>, Parameters<SearchLanguageService['translate']>>(
      async (_gatewayId, searchLanguage) => searchLanguage,
    );

    const ctx = await createTestingModuleWithDb({
      providers: [
        GatewayGameSearchService,
        { provide: GatewayRegistryService, useValue: registry },
        { provide: SearchLanguageService, useValue: { translate } },
      ],
    });

    service = ctx.module.get(GatewayGameSearchService);
    db = ctx.db;
    cache = ctx.cache;

    db.gameSource.findUnique.mockImplementation((async ({ where }: SourceLookup) => {
      const { gatewayId, externalId } = where.gatewayId_externalId;
      const gameId = imported.get(`${gatewayId}:${externalId}`);
      return gameId ? { gameId } : null;
    }) as never);

    const store = new Map<string, unknown>();
    cache.get.mockImplementation((async (key: string) => store.get(key)) as never);
    cache.set.mockImplementation((async (key: string, value: unknown) => {
      store.set(key, value);
      return value;
    }) as never);
  });

  describe('searchGames', () => {
    it('sends an untargeted search to every connected DataGateway that may search, each closing with its own SOURCE_DONE', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }))
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [halo] }));

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames.filter((frame) => frame.gatewayId === 'bgg')).toEqual([
        expect.objectContaining({ status: RESULT, game: catan }),
        expect.objectContaining({ status: RESULT, game: brass }),
        { correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
      expect(frames.filter((frame) => frame.gatewayId === 'igdb')).toEqual([
        expect.objectContaining({ status: RESULT, game: halo }),
        { correlationId: 'corr-1', gatewayId: 'igdb', status: SOURCE_DONE },
      ]);
    });

    it('marks a hit already imported from that gateway as in the system, with its local game id', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }));
      imported.set('bgg:13', 'game-catan');

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ game: catan, inSystem: true, gameId: 'game-catan' }),
          expect.objectContaining({ game: brass, inSystem: false, gameId: undefined }),
        ]),
      );
    });

    // A user is waiting on screen for a search (#925).
    it('asks each DataGateway as live traffic', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [catan] });
      registry.register('bgg', bgg);
      const searched = jest.spyOn(bgg, 'searchGames');

      await collect(service.searchGames(searchRequest()));

      expect(searched).toHaveBeenCalledWith(
        expect.objectContaining({ trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE }),
      );
    });

    it('searches only the valid ids of a targeted request, never a blank one', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }))
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [halo] }));

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg', ''] })));

      expect(registry.resolved).toEqual(['bgg']);
      expect(new Set(frames.map((frame) => frame.gatewayId))).toEqual(new Set(['bgg']));
    });

    it('treats a targeted request whose ids are all blank as an empty search, not a search of everything', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }));

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: [''] })));

      expect(frames).toEqual([]);
      expect(registry.resolved).toEqual([]);
    });

    // One id repeated must not start one search per copy (#1946).
    it('searches a DataGateway named more than once only once', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [catan] });
      registry.register('bgg', bgg);
      const searched = jest.spyOn(bgg, 'searchGames');

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg', 'bgg', 'bgg'] })));

      expect(searched).toHaveBeenCalledTimes(1);
      expect(registry.resolved).toEqual(['bgg']);
      expect(frames.filter((frame) => frame.status === SOURCE_DONE)).toHaveLength(1);
    });

    // gRPC is the coordinator's own boundary, so it refuses an over-limit list
    // whatever the API sent, before asking any DataGateway (#1946).
    it('refuses a list of more ids than a search may name with an ERROR frame, asking no DataGateway', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [catan] });
      registry.register('bgg', bgg);
      const searched = jest.spyOn(bgg, 'searchGames');
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      try {
        const gatewayIds = Array.from({ length: GAME_SEARCH_MAX_GATEWAY_IDS + 1 }, () => 'bgg');
        const frames = await collect(service.searchGames(searchRequest({ gatewayIds })));

        expect(frames).toEqual([expect.objectContaining({ correlationId: 'corr-1', gatewayId: '', status: ERROR })]);
        expect(searched).not.toHaveBeenCalled();
        expect(registry.resolved).toEqual([]);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('completes empty when nothing is targeted and no gateway is connected', async () => {
      await expect(collect(service.searchGames(searchRequest()))).resolves.toEqual([]);
    });

    it('leaves a connected DataGateway that may not search out of an untargeted search', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }))
        .register('enricher', new InMemoryGatewayDriver({ searchResults: [halo] }), [DataGatewayCapability.Fetch]);

      const frames = await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual(['bgg']);
      expect(new Set(frames.map((frame) => frame.gatewayId))).toEqual(new Set(['bgg']));
    });

    it('answers a named DataGateway that may not search as UNAVAILABLE, saying why', async () => {
      registry.register('enricher', new InMemoryGatewayDriver({ searchResults: [halo] }), [
        DataGatewayCapability.Fetch,
      ]);

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['enricher'] })));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'enricher',
          status: UNAVAILABLE,
          message: `DataGateway enricher doesn't declare Search`,
        },
      ]);
    });

    it('reports a gateway it cannot reach as UNAVAILABLE while the others still answer', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }));

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg', 'steam'] })));

      expect(frames.filter((frame) => frame.gatewayId === 'steam')).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'steam',
          status: UNAVAILABLE,
          message: 'DataGateway steam is not connected',
        },
      ]);
      expect(frames).toContainEqual(expect.objectContaining({ gatewayId: 'bgg', status: SOURCE_DONE }));
    });

    it('searches live when its route can’t be read, and answers UNAVAILABLE without the database’s error when that fails too', async () => {
      const outage = new Error("Can't reach database server at db:5432");
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }))
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [halo] }));
      jest.spyOn(registry, 'searchRoute').mockRejectedValue(outage);
      jest.spyOn(registry, 'resolveSearch').mockImplementation(async (gatewayId, filter) => {
        if (gatewayId === 'igdb') {
          throw outage;
        }

        return FakeRegistry.prototype.resolveSearch.call(registry, gatewayId, filter);
      });

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg', 'igdb'] })));

      expect(frames.filter((frame) => frame.gatewayId === 'bgg')).toEqual([
        expect.objectContaining({ status: RESULT, game: catan }),
        { correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
      expect(frames.filter((frame) => frame.gatewayId === 'igdb')).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'igdb',
          status: UNAVAILABLE,
          message: 'DataGateway igdb is not connected',
        },
      ]);
    });

    it('reports a gateway whose stream fails as ERROR with the failure, distinct from unreachable', async () => {
      const failing = new InMemoryGatewayDriver({ searchResults: [catan] });
      failing.failWith(new Error('upstream exploded'));
      registry.register('bgg', failing);

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'upstream exploded',
        },
      ]);
    });

    it('relays a gateway’s status frames with their messages, and drops a RESULT frame that carries no game', async () => {
      registry.register(
        'bgg',
        scriptedDriver({
          searchGames: [
            { correlationId: 'corr-1', status: RESULT },
            { correlationId: 'corr-1', status: RATE_LIMITED, message: 'slow down', retryAfterMs: 30_000 },
            { correlationId: 'corr-1', status: UNAVAILABLE, message: 'down for maintenance' },
            { correlationId: 'corr-1', status: ERROR, message: 'bad query' },
          ],
        }),
      );

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: RATE_LIMITED,
          message: 'slow down',
          retryAfterMs: 30_000,
        },
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: 'down for maintenance',
        },
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'bad query',
        },
      ]);
    });

    it('reports a frame whose status it does not recognize as an ERROR', async () => {
      registry.register('bgg', scriptedDriver({ searchGames: [{ correlationId: 'corr-1', status: UNSPECIFIED }] }));

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'Unknown status RESULT_STATUS_UNSPECIFIED',
        },
      ]);
    });

    it('ends a gateway’s results with its own ERROR frame when a dedup lookup fails, and caches none of them', async () => {
      // ERROR, like SOURCE_DONE, closes that gateway's part of the stream, so
      // it names the gateway rather than the no-gateway sentinel.
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }));
      db.gameSource.findUnique.mockImplementation((async ({ where }: SourceLookup) => {
        if (where.gatewayId_externalId.externalId === brass.externalId) {
          throw new Error('connection pool exhausted');
        }

        return null;
      }) as never);

      const frames = await collect(service.searchGames(searchRequest()));
      registry.resolved.length = 0;
      await collect(service.searchGames(searchRequest()));

      expect(frames).toEqual([
        expect.objectContaining({ status: RESULT, game: catan }),
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'connection pool exhausted',
        },
      ]);
      expect(registry.resolved).toEqual(['bgg']);
    });

    it('never lets SOURCE_DONE overtake RESULT frames whose dedup lookups are still in flight', async () => {
      // SOURCE_DONE maps synchronously while each RESULT waits on a lookup, so
      // anything but in-order mapping lets a consumer finalize the source early.
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }));
      db.gameSource.findUnique.mockImplementation((() => delay(5).then(() => null)) as never);

      const frames = await collect(service.searchGames(searchRequest()));

      expect(frames.map((frame) => [frame.status, frame.game?.externalId])).toEqual([
        [RESULT, '13'],
        [RESULT, '224517'],
        [SOURCE_DONE, undefined],
      ]);
    });
  });

  // An Admin can follow these lines while the server runs (#876).
  describe('searchGames debug lines', () => {
    let debug: jest.SpyInstance;

    beforeEach(() => {
      debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => debug.mockRestore());

    const lines = () => debug.mock.calls.map(([line]) => String(line));

    it('leave the search text out, live and replayed from the cache (#876)', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }));
      const request = searchRequest({ gatewayIds: ['bgg'], query: 'sekret-search' });

      await collect(service.searchGames(request));
      await collect(service.searchGames(request));

      expect(lines()).toEqual(
        expect.arrayContaining([
          'Received search request for gateways [bgg]',
          'Initiating search on gateway bgg',
          'Cache miss for gateway bgg',
          'Cache hit for gateway bgg',
        ]),
      );
      expect(lines().join('\n')).not.toContain('sekret-search');
    });
  });

  // A DataGateway's words can quote what it was asked, so a log line names
  // only the status or the kind of failure, and the frame keeps the message
  // (#876).
  describe('what a DataGateway says of its failures', () => {
    const quoting = 'upstream refused q=sekret-search';

    const asks = {
      'a search': () => collect(service.searchGames(searchRequest({ gatewayIds: ['bgg'], query: 'sekret-search' }))),
      'an expansion list': () =>
        collect(service.fetchExpansions({ correlationId: 'corr-1', gatewayId: 'bgg', baseExternalId: '13' })),
      'a family’s page': () =>
        collect(
          service.fetchFamilyGames({
            correlationId: 'corr-1',
            gatewayId: 'bgg',
            familyExternalId: '3',
            limit: 20,
            offset: 0,
          }),
        ),
      'a game fetch': () => collect(service.fetchGame({ correlationId: 'corr-1', gatewayId: 'bgg', externalId: '13' })),
    };
    const lists = ['a search', 'an expansion list', 'a family’s page'] as const;
    const everyAsk = [...lists, 'a game fetch'] as const;

    let spies: Record<'debug' | 'log' | 'warn' | 'error', jest.SpyInstance>;

    const written = (...levels: (keyof typeof spies)[]) =>
      JSON.stringify(levels.flatMap((level) => spies[level].mock.calls));

    const expectNoneLogged = () => {
      expect(written('warn', 'error')).toContain('bgg');
      expect(written('debug', 'log', 'warn', 'error')).not.toContain('sekret-search');
    };

    beforeEach(() => {
      const silence = (level: 'debug' | 'log' | 'warn' | 'error') =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
      spies = { debug: silence('debug'), log: silence('log'), warn: silence('warn'), error: silence('error') };
    });

    afterEach(() => jest.restoreAllMocks());

    describe.each(lists)('to %s', (list) => {
      it.each([
        ['an ERROR frame', ERROR],
        ['a rate limit', RATE_LIMITED],
        ['an unavailable upstream', UNAVAILABLE],
      ])('relays the message of %s and logs none of it', async (_label, status) => {
        const frames = [{ correlationId: 'corr-1', status, message: quoting }];
        registry.register(
          'bgg',
          scriptedDriver({ searchGames: frames, fetchExpansions: frames, fetchFamilyGames: frames }),
        );

        const [frame] = await asks[list]();

        expect(frame).toMatchObject({ status, message: quoting });
        expectNoneLogged();
      });
    });

    // Every list ends in a final frame, so one that just stops isn't whole. A
    // search naming no DataGateway would otherwise leave it out unsaid (#1574).
    it.each(lists)('answers UNAVAILABLE when the answer to %s just stops', async (list) => {
      registry.register('bgg', scriptedDriver({}));

      await expect(asks[list]()).resolves.toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: 'DataGateway bgg ended its answer without finishing it',
        },
      ]);
      expect(spies.warn).toHaveBeenCalledWith('DataGateway bgg ended its answer with no final frame');
    });

    it.each(everyAsk)('logs none of a stream error’s message, for %s', async (ask) => {
      const failing = () => throwError(() => new Error(quoting));
      registry.register(
        'bgg',
        Object.assign(new InMemoryGatewayDriver(), {
          searchGames: failing,
          fetchExpansions: failing,
          fetchFamilyGames: failing,
          fetchGame: failing,
        }),
      );

      const [frame] = await asks[ask]();

      expect(frame).toMatchObject({ status: ERROR, message: quoting });
      expectNoneLogged();
    });

    it.each(everyAsk)('logs none of the message of a DataGateway that can’t be connected, for %s', async (ask) => {
      jest.spyOn(registry, 'resolveSearch').mockRejectedValue(new Error(quoting));
      jest.spyOn(registry, 'resolveWithFormats').mockRejectedValue(new Error(quoting));

      const [frame] = await asks[ask]();

      expect(frame).toMatchObject({ status: UNAVAILABLE, message: 'DataGateway bgg is not connected' });
      expectNoneLogged();
    });

    it('logs none of the message of a search that fails before it’s sent', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }));
      translate.mockRejectedValue(new Error(quoting));

      const [frame] = await asks['a search']();

      expect(frame).toMatchObject({ status: ERROR, message: quoting });
      expectNoneLogged();
    });
  });

  describe('searchGames filter', () => {
    const tabletopOnly: proto.SearchFilter = {
      platformTypes: [TABLETOP],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
    };

    /** The searches a driver was sent. */
    const sentTo = (driver: InMemoryGatewayDriver) => jest.spyOn(driver, 'searchGames');

    const games = (frames: proto.SearchGameResult[]) => frames.flatMap((frame) => (frame.game ? [frame.game] : []));

    it('leaves a DataGateway whose coverage doesn’t overlap the filter out of an untargeted search', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [tabletopCatan] }), EVERY_CAPABILITY, {
          coverage: TABLETOP_GAMES,
        })
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [catanOnPc] }), EVERY_CAPABILITY, {
          coverage: VIDEO_GAMES,
        });

      const frames = await collect(service.searchGames(searchRequest({ filter: tabletopOnly })));

      expect(registry.resolved).toEqual(['bgg']);
      expect(new Set(frames.map((frame) => frame.gatewayId))).toEqual(new Set(['bgg']));
    });

    it('answers a named DataGateway whose coverage doesn’t overlap the filter with SOURCE_DONE alone, without asking it', async () => {
      const igdb = new InMemoryGatewayDriver({ searchResults: [catanOnPc] });
      registry.register('igdb', igdb, EVERY_CAPABILITY, { coverage: VIDEO_GAMES });
      const searched = sentTo(igdb);

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['igdb'], filter: tabletopOnly })));

      expect(frames).toEqual([{ correlationId: 'corr-1', gatewayId: 'igdb', status: SOURCE_DONE }]);
      expect(searched).not.toHaveBeenCalled();
    });

    it('answers a named DataGateway that may not search as UNAVAILABLE, saying why, whatever its coverage', async () => {
      registry.register('igdb', new InMemoryGatewayDriver(), [DataGatewayCapability.Fetch], { coverage: VIDEO_GAMES });

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['igdb'], filter: tabletopOnly })));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'igdb',
          status: UNAVAILABLE,
          message: `DataGateway igdb doesn't declare Search`,
        },
      ]);
    });

    it('sends a DataGateway the filter on the axes its search narrows by alone, each value once', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [tabletopCatan] });
      registry.register('bgg', bgg, EVERY_CAPABILITY, {
        coverage: TABLETOP_GAMES,
        filterableAxes: [SearchFilterAxis.ContentType],
      });
      const searched = sentTo(bgg);

      await collect(
        service.searchGames(
          searchRequest({
            filter: {
              platformTypes: [TABLETOP],
              contentTypes: [EXPANSION, BASE_GAME, EXPANSION],
              gameTypes: [],
              excludedGameTypes: [],
            },
          }),
        ),
      );

      expect(searched).toHaveBeenCalledWith(
        expect.objectContaining({
          filter: { platformTypes: [], contentTypes: [BASE_GAME, EXPANSION], gameTypes: [], excludedGameTypes: [] },
        }),
      );
    });

    it('sends no filter to a DataGateway whose search narrows by none of the filter’s axes', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [tabletopCatan] });
      registry.register('bgg', bgg, EVERY_CAPABILITY, {
        coverage: TABLETOP_GAMES,
        filterableAxes: [SearchFilterAxis.ContentType],
      });
      const searched = sentTo(bgg);

      await collect(service.searchGames(searchRequest({ filter: tabletopOnly })));

      expect(searched.mock.calls[0]?.[0]).not.toHaveProperty('filter');
    });

    it('removes every result the filter excludes, however the DataGateway narrowed', async () => {
      // It declares content type but ignores the filter, as a loose upstream might.
      registry.register(
        'loose',
        new InMemoryGatewayDriver({ searchResults: [tabletopCatan, seafarers, catanOnPc, unclassified] }),
        EVERY_CAPABILITY,
        { filterableAxes: [SearchFilterAxis.ContentType] },
      );

      const frames = await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [TABLETOP], contentTypes: [BASE_GAME], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );

      expect(games(frames)).toEqual([tabletopCatan]);
      expect(frames.at(-1)).toEqual({ correlationId: 'corr-1', gatewayId: 'loose', status: SOURCE_DONE });
    });

    it('never matches a value the DataGateway left unknown, nor a game sent without platforms', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [tabletopCatan, unclassified] }));

      const byContent = await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [], contentTypes: [BASE_GAME], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );
      const byPlatform = await collect(service.searchGames(searchRequest({ filter: tabletopOnly })));

      expect(games(byContent)).toEqual([tabletopCatan]);
      expect(games(byPlatform)).toEqual([tabletopCatan]);
    });

    // A publish year narrows but never skips a DataGateway: none declares which
    // years it covers (#719).
    describe('by publish year', () => {
      const dated = (externalId: string, yearPublished?: number): proto.GameSearchData => ({
        ...searchHit(externalId, externalId),
        yearPublished,
      });

      const byYear = (publishYear: proto.IntRange): proto.SearchFilter => ({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        publishYear,
      });

      const [old, nineties, recent, undated] = [
        dated('old', 1989),
        dated('nineties', 1995),
        dated('recent', 2010),
        dated('undated'),
      ];

      it('removes every result outside the publish-year range, on the live path and on replay', async () => {
        // It narrows by nothing, so it's asked one search for both and the year applies on the way out.
        registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [old, nineties, undated] }));

        const live = await collect(service.searchGames(searchRequest({ filter: byYear({ min: 1990, max: 2000 }) })));
        registry.resolved.length = 0;
        const replay = await collect(
          service.searchGames(searchRequest({ filter: byYear({ max: 1989, includeUnknown: true }) })),
        );

        expect(games(live)).toEqual([nineties]);
        expect(registry.resolved).toEqual([]);
        expect(games(replay)).toEqual([old, undated]);
      });

      it('sends the range to a DataGateway that narrows by publish year', async () => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [recent] });
        registry.register('bgg', bgg, EVERY_CAPABILITY, { filterableAxes: [SearchFilterAxis.PublishYear] });
        const searched = sentTo(bgg);

        await collect(service.searchGames(searchRequest({ filter: byYear({ min: 2000, includeUnknown: false }) })));

        expect(searched).toHaveBeenCalledWith(
          expect.objectContaining({
            filter: {
              platformTypes: [],
              contentTypes: [],
              gameTypes: [],
              excludedGameTypes: [],
              publishYear: { min: 2000 },
            },
          }),
        );
      });

      // One that narrows upstream leaves undated games out of a strict search's
      // answer, so a loose search replaying that entry would never see them.
      it('keys a search that keeps unknown publish years apart from one that doesn’t', async () => {
        registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [undated] }), EVERY_CAPABILITY, {
          filterableAxes: [SearchFilterAxis.PublishYear],
        });

        await collect(service.searchGames(searchRequest({ filter: byYear({ min: 1990 }) })));
        await collect(service.searchGames(searchRequest({ filter: byYear({ min: 1990, includeUnknown: true }) })));

        const [strictKey, looseKey] = cache.get.mock.calls.map(([key]) => key);
        expect(strictKey).toBeDefined();
        expect(looseKey).not.toBe(strictKey);
        expect(registry.resolved).toEqual(['bgg', 'bgg']);
      });

      it('asks a DataGateway that narrows by publish year again for each range it hasn’t been asked', async () => {
        registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [nineties] }), EVERY_CAPABILITY, {
          filterableAxes: [SearchFilterAxis.PublishYear],
        });

        for (const range of [{ min: 1990 }, { min: 2000 }, { max: 1990 }, { max: 2000 }, { min: 2000 }]) {
          await collect(service.searchGames(searchRequest({ filter: byYear(range) })));
        }

        expect(registry.resolved).toEqual(['bgg', 'bgg', 'bgg', 'bgg']);
      });

      it('sends a DataGateway that doesn’t narrow by publish year no year, and still filters its results', async () => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [old, recent] });
        registry.register('bgg', bgg, EVERY_CAPABILITY, { filterableAxes: [SearchFilterAxis.ContentType] });
        const searched = sentTo(bgg);

        const frames = await collect(service.searchGames(searchRequest({ filter: byYear({ min: 2000 }) })));

        expect(searched.mock.calls[0]?.[0]).not.toHaveProperty('filter');
        expect(games(frames)).toEqual([recent]);
      });
    });

    // Declaring player count or play time promises that a DataGateway's
    // results carry the value and that its search narrows by it. Without it, a
    // search that keeps no unknown values can't count on any result passing,
    // so the DataGateway isn't asked, and answers UNFILTERABLE (#869).
    describe('by player count and play time', () => {
      const forPlayers = (externalId: string, minPlayers?: number, maxPlayers?: number): proto.GameSearchData => ({
        ...searchHit(externalId, externalId),
        minPlayers,
        maxPlayers,
      });

      const byPlayers = (playerCount: proto.IntRange, contentTypes: proto.ContentType[] = []): proto.SearchFilter => ({
        platformTypes: [],
        contentTypes,
        gameTypes: [],
        excludedGameTypes: [],
        playerCount,
      });

      const byPlayTime = (playTime: proto.IntRange): proto.SearchFilter => ({
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        playTime,
      });

      const [twoToSix, twoToThree, uncounted] = [
        forPlayers('two-to-six', 2, 6),
        forPlayers('two-to-three', 2, 3),
        forPlayers('uncounted'),
      ];

      it('answers UNFILTERABLE for a DataGateway that does not declare player count, without asking it (#869)', async () => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [twoToSix] });
        registry.register('bgg', bgg, EVERY_CAPABILITY, { filterableAxes: [SearchFilterAxis.ContentType] });
        const searched = sentTo(bgg);

        const frames = await collect(service.searchGames(searchRequest({ filter: byPlayers({ min: 4 }) })));

        expect(frames).toEqual([{ correlationId: 'corr-1', gatewayId: 'bgg', status: UNFILTERABLE }]);
        expect(searched).not.toHaveBeenCalled();
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
      });

      it('asks it when the player-count range keeps unknown values', async () => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [twoToSix, twoToThree, uncounted] });
        registry.register('bgg', bgg, EVERY_CAPABILITY, { filterableAxes: [SearchFilterAxis.ContentType] });
        const searched = sentTo(bgg);

        const frames = await collect(
          service.searchGames(searchRequest({ filter: byPlayers({ min: 4, includeUnknown: true }, [BASE_GAME]) })),
        );

        expect(searched).toHaveBeenCalledWith(
          expect.objectContaining({
            filter: { platformTypes: [], contentTypes: [BASE_GAME], gameTypes: [], excludedGameTypes: [] },
          }),
        );
        expect(games(frames)).toEqual([twoToSix, uncounted]);
      });

      // A named DataGateway this process hasn't connected is searched live, and
      // its search filters are read as it's resolved (#722).
      it('answers UNFILTERABLE on the live path too', async () => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [twoToSix] });
        const searched = sentTo(bgg);
        jest.spyOn(registry, 'searchRoute').mockResolvedValue({ routable: false });
        jest.spyOn(registry, 'resolveSearch').mockResolvedValue({
          driver: bgg,
          filterableAxes: [],
          contentFormat: ContentFormat.PlainText,
          languageFormats: BY_TAG,
          upstream: null,
        });

        const frames = await collect(
          service.searchGames(searchRequest({ gatewayIds: ['bgg'], filter: byPlayers({ min: 4 }) })),
        );

        expect(frames).toEqual([{ correlationId: 'corr-1', gatewayId: 'bgg', status: UNFILTERABLE }]);
        expect(searched).not.toHaveBeenCalled();
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
      });

      it('answers SOURCE_DONE, not UNFILTERABLE, when coverage misses as well', async () => {
        const igdb = new InMemoryGatewayDriver({ searchResults: [catanOnPc] });
        registry.register('igdb', igdb, EVERY_CAPABILITY, { coverage: VIDEO_GAMES });
        const searched = sentTo(igdb);

        const frames = await collect(
          service.searchGames(
            searchRequest({ gatewayIds: ['igdb'], filter: { ...byPlayers({ min: 4 }), platformTypes: [TABLETOP] } }),
          ),
        );

        expect(frames).toEqual([{ correlationId: 'corr-1', gatewayId: 'igdb', status: SOURCE_DONE }]);
        expect(searched).not.toHaveBeenCalled();
      });

      // A bound alone is one count, so these are one search. They're sent as
      // the same range, so they share one entry and one upstream call (#869).
      it('keys a player count given by either bound alone or by both as one search', async () => {
        registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [twoToSix] }), EVERY_CAPABILITY, {
          filterableAxes: [SearchFilterAxis.PlayerCount],
        });

        for (const playerCount of [{ min: 5 }, { max: 5 }, { min: 5, max: 5 }]) {
          await collect(service.searchGames(searchRequest({ filter: byPlayers(playerCount) })));
        }

        const keys = cache.get.mock.calls.map(([key]) => key);
        expect(keys).toHaveLength(3);
        expect(new Set(keys).size).toBe(1);
        expect(registry.resolved).toEqual(['bgg']);
      });

      // One that narrows upstream answers each of these differently, so no two
      // may share an entry. The unfiltered search is among them: a range whose
      // one bound left no mark on the key would collide with it. A player count
      // is sent with both bounds, so its ranges differ in one bound at a time
      // (#869).
      it('keys the cache by each bound of both ranges, and whether each keeps unknown values', async () => {
        registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [twoToSix] }), EVERY_CAPABILITY, {
          filterableAxes: [SearchFilterAxis.PlayerCount, SearchFilterAxis.PlayTime],
        });
        const filters: proto.SearchFilter[] = [
          { platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [] },
          byPlayers({ min: 3 }),
          byPlayers({ min: 3, max: 5 }),
          byPlayers({ min: 2, max: 5 }),
          byPlayers({ min: 3, includeUnknown: true }),
          byPlayTime({ min: 3 }),
          byPlayTime({ max: 3 }),
          byPlayTime({ min: 3, includeUnknown: true }),
        ];

        for (const filter of filters) {
          await collect(service.searchGames(searchRequest({ filter })));
        }

        expect(new Set(cache.get.mock.calls.map(([key]) => key)).size).toBe(filters.length);
      });
    });
  });

  // Each DataGateway names languages its own way, so it's sent the search
  // language in a code it accepts, never the tag the request carried (#39).
  describe('the search language', () => {
    const TRANSLATIONS: Readonly<Record<string, string | undefined>> = { de: 'German', 'de-AT': 'German' };

    beforeEach(() => {
      translate.mockImplementation(async (_gatewayId, searchLanguage) => TRANSLATIONS[searchLanguage ?? '']);
    });

    const operations: {
      ask: (searchLanguage: string) => Observable<unknown>;
      method: 'fetchExpansions' | 'fetchFamilyGames' | 'fetchGame' | 'searchGames';
    }[] = [
      {
        method: 'searchGames',
        ask: (searchLanguage) => service.searchGames(searchRequest({ gatewayIds: ['bgg'], searchLanguage })),
      },
      {
        method: 'fetchGame',
        ask: (searchLanguage) =>
          service.fetchGame({ correlationId: 'corr-1', gatewayId: 'bgg', externalId: '13', searchLanguage }),
      },
      {
        method: 'fetchExpansions',
        ask: (searchLanguage) =>
          service.fetchExpansions({ correlationId: 'corr-1', gatewayId: 'bgg', baseExternalId: '13', searchLanguage }),
      },
      {
        method: 'fetchFamilyGames',
        ask: (searchLanguage) =>
          service.fetchFamilyGames({
            correlationId: 'corr-1',
            gatewayId: 'bgg',
            familyExternalId: '3',
            searchLanguage,
            limit: 20,
            offset: 0,
          }),
      },
    ];

    describe.each(operations)('on $method', ({ method, ask }) => {
      it.each([
        { tag: 'de', sent: 'German' },
        { tag: 'fr', sent: undefined },
      ])('sends the DataGateway $sent for $tag (#39)', async ({ tag, sent }) => {
        const bgg = new InMemoryGatewayDriver({ searchResults: [catan] });
        registry.register('bgg', bgg, EVERY_CAPABILITY, { languageFormats: BY_NAME });
        const asked = jest.spyOn(bgg, method);

        await collect(ask(tag));

        expect(translate).toHaveBeenCalledTimes(1);
        expect(translate).toHaveBeenCalledWith('bgg', tag, BY_NAME);
        expect(asked).toHaveBeenCalledTimes(1);
        expect(asked.mock.calls[0][0].searchLanguage).toBe(sent);
      });
    });

    it('translates one search for each DataGateway, by its own id and formats (#39)', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }), EVERY_CAPABILITY, {
          languageFormats: BY_NAME,
        })
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [halo] }), EVERY_CAPABILITY, {
          languageFormats: BY_TAG,
        });

      await collect(service.searchGames(searchRequest({ searchLanguage: 'de' })));

      // Once each: a cache miss asks with the request its key was built from.
      expect(translate.mock.calls).toEqual([
        ['bgg', 'de', BY_NAME],
        ['igdb', 'de', BY_TAG],
      ]);
    });

    // A named DataGateway this process hasn't connected is searched live, and
    // its formats are read as it's resolved (#722).
    it('translates on the live path too, once the DataGateway is resolved (#39)', async () => {
      const bgg = new InMemoryGatewayDriver({ searchResults: [catan] });
      registry.register('bgg', bgg, EVERY_CAPABILITY, { languageFormats: BY_NAME });
      jest.spyOn(registry, 'searchRoute').mockResolvedValue({ routable: false });
      const asked = jest.spyOn(bgg, 'searchGames');

      await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg'], searchLanguage: 'de' })));

      expect(translate.mock.calls).toEqual([['bgg', 'de', BY_NAME]]);
      expect(asked).toHaveBeenCalledWith(expect.objectContaining({ searchLanguage: 'German' }));
    });

    it.each(operations.filter(({ method }) => method !== 'fetchGame'))(
      'caches $method by the language the DataGateway was sent (#39)',
      async ({ method, ask }) => {
        const bgg = new InMemoryGatewayDriver({
          searchResults: [catan],
          expansionsByBaseExternalId: { '13': [brass] },
        });
        registry.register('bgg', bgg);
        const asked = jest.spyOn(bgg, method);

        await collect(ask('de'));
        await collect(ask('de-AT'));
        expect(asked).toHaveBeenCalledTimes(1);

        await collect(ask('fr'));
        expect(asked).toHaveBeenCalledTimes(2);

        // Translated to nothing, it shares the entry of a request with none.
        await collect(ask(''));
        expect(asked).toHaveBeenCalledTimes(2);
      },
    );

    it("still answers when the language can't be translated (#39)", async () => {
      translate.mockResolvedValue(undefined);
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }));

      const frames = await collect(service.searchGames(searchRequest({ searchLanguage: 'de' })));

      expect(frames).toEqual([
        expect.objectContaining({ status: RESULT, game: catan }),
        { correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
    });

    it('answers UNAVAILABLE for a DataGateway that may not fetch expansions before translating or reading the cache', async () => {
      registry.register('steam', new InMemoryGatewayDriver({ searchResults: [halo] }), [DataGatewayCapability.Search]);

      const frames = await collect(
        service.fetchExpansions({
          correlationId: 'corr-1',
          gatewayId: 'steam',
          baseExternalId: '13',
          searchLanguage: 'de',
        }),
      );

      expect(frames).toEqual([
        expect.objectContaining({ status: UNAVAILABLE, message: "DataGateway steam doesn't declare FetchExpansions" }),
      ]);
      expect(translate).not.toHaveBeenCalled();
      expect(cache.get).not.toHaveBeenCalled();
    });
  });

  describe('searchGames cache', () => {
    beforeEach(() => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }));
    });

    it('keys a long query and search language no longer than a short one (#1969)', async () => {
      await collect(
        service.searchGames(searchRequest({ query: 'x'.repeat(100_000), searchLanguage: 'y'.repeat(100_000) })),
      );

      const [[key]] = cache.get.mock.calls;
      expect(key.length).toBeLessThan(512);
    });

    it('keys a search by its search language, so one language’s results never answer another (#1969)', async () => {
      await collect(service.searchGames(searchRequest()));
      await collect(service.searchGames(searchRequest({ searchLanguage: 'en' })));
      await collect(service.searchGames(searchRequest({ searchLanguage: 'de' })));

      const keys = cache.get.mock.calls.map(([key]) => key);
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(3);
    });

    it('stops replaying a DataGateway’s cached results once it may no longer search, and says why', async () => {
      await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg'] })));

      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, brass] }), [
        DataGatewayCapability.Fetch,
      ]);
      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg'] })));

      expect(frames).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: `DataGateway bgg doesn't declare Search`,
        },
      ]);
    });

    it('replays a completed search from the cache without asking the gateway again', async () => {
      await collect(service.searchGames(searchRequest()));
      registry.resolved.length = 0;

      const replay = await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual([]);
      // Replay looks dedup up concurrently, so only SOURCE_DONE's place is fixed.
      expect(replay).toHaveLength(3);
      expect(replay.slice(0, 2)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: RESULT, game: catan }),
          expect.objectContaining({ status: RESULT, game: brass }),
        ]),
      );
      expect(replay.at(-1)).toEqual({ correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE });
    });

    it('resolves dedup afresh on a replay, so a game imported since the first search shows as in the system', async () => {
      await collect(service.searchGames(searchRequest()));
      imported.set('bgg:13', 'game-catan');
      registry.resolved.length = 0;

      const replay = await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual([]);
      expect(replay).toContainEqual(expect.objectContaining({ game: catan, inSystem: true, gameId: 'game-catan' }));
    });

    it('caches what the DataGateway answered and filters it again on replay, so searches it would answer alike share the entry', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [tabletopCatan, seafarers] }));

      const live = await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [], contentTypes: [BASE_GAME], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );
      registry.resolved.length = 0;
      const replay = await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [], contentTypes: [EXPANSION], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );

      expect(registry.resolved).toEqual([]);
      expect(live.filter((frame) => frame.status === RESULT)).toEqual([
        expect.objectContaining({ game: tabletopCatan }),
      ]);
      expect(replay).toEqual([
        expect.objectContaining({ status: RESULT, game: seafarers }),
        { correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
    });

    // The game type lists are part of what a declaring DataGateway is sent, so
    // part of its key. One that doesn't declare them keeps one entry, filtered
    // on each replay (#1570).
    it.each([
      ['asks a DataGateway that declares the game type axis again', [SearchFilterAxis.GameType], 1],
      ['filters one cached answer for a DataGateway that does not declare it', [], 0],
    ])('%s, for a search leaving game types out (#1570)', async (_label, filterableAxes, resolvedAgain) => {
      const magic = { ...searchHit('magic', 'Magic'), gameType: proto.GameType.GAME_TYPE_TRADING_CARD_GAME };
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan, magic] }), undefined, {
        filterableAxes,
      });
      const found = async (overrides?: Parameters<typeof searchRequest>[0]) =>
        (await collect(service.searchGames(searchRequest(overrides))))
          .flatMap((frame) => frame.game?.externalId ?? [])
          .sort();

      const everything = await found();
      registry.resolved.length = 0;
      const narrowed = await found({
        filter: {
          platformTypes: [],
          contentTypes: [],
          gameTypes: [],
          excludedGameTypes: [proto.GameType.GAME_TYPE_TRADING_CARD_GAME],
        },
      });

      expect(registry.resolved).toHaveLength(resolvedAgain);
      expect(everything).toEqual(['13', 'magic']);
      expect(narrowed).toEqual(['13']);
    });

    it('asks a DataGateway again for a filter it narrows by that differs from the one it was asked', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [tabletopCatan, seafarers] }), undefined, {
        filterableAxes: [SearchFilterAxis.ContentType],
      });

      await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [], contentTypes: [BASE_GAME], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );
      await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [], contentTypes: [EXPANSION], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );
      await collect(
        service.searchGames(
          searchRequest({
            filter: { platformTypes: [TABLETOP], contentTypes: [EXPANSION], gameTypes: [], excludedGameTypes: [] },
          }),
        ),
      );

      expect(registry.resolved).toEqual(['bgg', 'bgg']);
    });

    it('does not serve one query from another query’s cached results', async () => {
      await collect(service.searchGames(searchRequest({ query: 'catan' })));
      registry.resolved.length = 0;

      await collect(service.searchGames(searchRequest({ query: 'brass' })));

      expect(registry.resolved).toEqual(['bgg']);
    });

    it('does not cache a search the gateway reported a problem in, so the next one asks it again', async () => {
      registry.register(
        'bgg',
        scriptedDriver({
          searchGames: [
            { correlationId: 'corr-1', status: RESULT, game: catan },
            { correlationId: 'corr-1', status: RATE_LIMITED, message: 'slow down', retryAfterMs: 30_000 },
            { correlationId: 'corr-1', status: SOURCE_DONE },
          ],
        }),
      );

      await collect(service.searchGames(searchRequest()));
      registry.resolved.length = 0;
      await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual(['bgg']);
    });

    it('ends a replay with an ERROR frame when a dedup lookup fails', async () => {
      await collect(service.searchGames(searchRequest()));
      registry.resolved.length = 0;
      db.gameSource.findUnique.mockRejectedValue(new Error('connection pool exhausted'));

      const replay = await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual([]);
      expect(replay).toEqual([
        {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'connection pool exhausted',
        },
      ]);
    });

    it('asks a DataGateway its cache misses through the route it read, without resolving it again', async () => {
      const resolveSearch = jest.spyOn(registry, 'resolveSearch');

      const frames = await collect(service.searchGames(searchRequest()));

      expect(resolveSearch).not.toHaveBeenCalled();
      expect(registry.resolved).toEqual(['bgg']);
      expect(frames.filter((frame) => frame.status === RESULT)).toHaveLength(2);
    });

    it('answers UNAVAILABLE when a DataGateway its cache misses can’t be connected', async () => {
      jest.spyOn(registry, 'searchRoute').mockResolvedValue({
        routable: true,
        covers: true,
        filterableAxes: [],
        contentFormat: null,
        languageFormats: BY_TAG,
        upstream: null,
        driver: () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:50051')),
      });

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['bgg'] })));

      expect(frames).toEqual([
        { correlationId: 'corr-1', gatewayId: 'bgg', status: UNAVAILABLE, message: 'DataGateway bgg is not connected' },
      ]);
    });

    it('falls through to the gateway when the cache cannot be read', async () => {
      cache.get.mockRejectedValueOnce(new Error('cache down'));

      const frames = await collect(service.searchGames(searchRequest()));

      expect(registry.resolved).toEqual(['bgg']);
      expect(frames.filter((frame) => frame.status === RESULT)).toHaveLength(2);
    });

    it('still completes the search, and logs the failure, when the cache cannot be written', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      cache.set.mockRejectedValueOnce(new Error('cache down'));

      try {
        const frames = await collect(service.searchGames(searchRequest()));

        expect(frames.at(-1)).toEqual({ correlationId: 'corr-1', gatewayId: 'bgg', status: SOURCE_DONE });
        expect(warn).toHaveBeenCalledWith('Search cache write failed for DataGateway bgg: cache down');
      } finally {
        warn.mockRestore();
      }
    });
  });

  // A result another DataGateway already brought is the same game, so it is in
  // the catalog as an import of it would find (#927).
  describe('a game another DataGateway brought (#927)', () => {
    const portal = searchHit('620', 'Portal 2');
    const portalAtIgdb: proto.GameSearchData = {
      ...searchHit('71', 'Portal 2'),
      crossReferences: [{ id: '620', upstream: proto.Upstream.UPSTREAM_STEAM }],
    };

    /** How a DataGateway link of the stored game can name each result. */
    const NAMED_BY_A_LINK = { crossReferences: { some: { itemId: '620', upstream: 'Steam' } } };
    const LINKED_TO_THE_APP = { externalId: { in: ['620'] }, gateway: { is: { upstream: 'Steam' } } };

    /** Answers a lookup that asks for `link` with a link of each game, and any other with none. */
    const linked = (link: unknown, ...gameIds: string[]) =>
      db.gameSource.findMany.mockImplementation((async ({ where: { game: _live, ...asked } }: LinksLookup) =>
        isDeepStrictEqual(asked, link)
          ? gameIds.map((gameId) => ({ gameId, game: { contentType: ContentType.BaseGame, gameSources: [] } }))
          : []) as never);

    const results = (frames: proto.SearchGameResult[]) =>
      frames.filter((frame) => frame.status === RESULT).map(({ gameId, inSystem }) => ({ gameId, inSystem }));

    beforeEach(() => {
      registry
        .register('steam', new InMemoryGatewayDriver({ searchResults: [portal] }), undefined, {
          upstream: Upstream.Steam,
        })
        .register('igdb', new InMemoryGatewayDriver({ searchResults: [portalAtIgdb] }), undefined, {
          upstream: Upstream.IGDB,
        });
      db.gameSource.findMany.mockResolvedValue([]);
    });

    it.each([
      ['a Steam result that an IGDB link names', 'steam', NAMED_BY_A_LINK],
      ['an IGDB result that names an imported Steam app', 'igdb', LINKED_TO_THE_APP],
    ])('marks %s as in the catalog, live and on a replay', async (_label, gatewayId, link) => {
      linked(link, 'game-portal');
      const request = searchRequest({ gatewayIds: [gatewayId] });

      const live = await collect(service.searchGames(request));
      registry.resolved.length = 0;
      const replay = await collect(service.searchGames(request));

      expect(registry.resolved).toEqual([]);
      expect(results(live)).toEqual([{ gameId: 'game-portal', inSystem: true }]);
      expect(results(replay)).toEqual([{ gameId: 'game-portal', inSystem: true }]);
    });

    // A DataGateway this process hasn't connected has no route, so its row is
    // read as it's resolved.
    it('marks a result of a DataGateway reached without a route', async () => {
      linked(NAMED_BY_A_LINK, 'game-portal');
      jest.spyOn(registry, 'searchRoute').mockResolvedValue({ routable: false });

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['steam'] })));

      expect(results(frames)).toEqual([{ gameId: 'game-portal', inSystem: true }]);
    });

    it('marks an expansion and a game of a family too, live and on a replay', async () => {
      linked(NAMED_BY_A_LINK, 'game-portal');
      registry.register(
        'steam',
        scriptedDriver({
          fetchExpansions: [
            { correlationId: 'corr-1', status: RESULT, game: portal },
            { correlationId: 'corr-1', status: SOURCE_DONE },
          ],
          fetchFamilyGames: [
            { correlationId: 'corr-1', status: RESULT, game: portal },
            { correlationId: 'corr-1', status: SOURCE_DONE, total: 1 },
          ],
        }),
        undefined,
        { upstream: Upstream.Steam },
      );
      const lists = [
        () => service.fetchExpansions({ correlationId: 'corr-1', gatewayId: 'steam', baseExternalId: '400' }),
        () =>
          service.fetchFamilyGames({
            correlationId: 'corr-1',
            gatewayId: 'steam',
            familyExternalId: '3',
            limit: 20,
            offset: 0,
          }),
      ];

      for (const list of lists) {
        expect(results(await collect(list()))).toEqual([{ gameId: 'game-portal', inSystem: true }]);
        expect(results(await collect(list()))).toEqual([{ gameId: 'game-portal', inSystem: true }]);
      }
    });

    // An import would create a game, so the result isn't in the catalog.
    it('leaves out a result several games match', async () => {
      linked(NAMED_BY_A_LINK, 'game-a', 'game-b');

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['steam'] })));

      expect(results(frames)).toEqual([{ gameId: undefined, inSystem: false }]);
    });

    it('leaves out a base game whose only match is an add-on', async () => {
      db.gameSource.findMany.mockResolvedValue([
        { gameId: 'game-dlc', game: { contentType: ContentType.DLC, gameSources: [] } },
      ] as never);

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['steam'] })));

      expect(results(frames)).toEqual([{ gameId: undefined, inSystem: false }]);
    });

    it('looks no further for a result its own DataGateway brought', async () => {
      imported.set('igdb:71', 'game-portal');

      const frames = await collect(service.searchGames(searchRequest({ gatewayIds: ['igdb'] })));

      expect(results(frames)).toEqual([{ gameId: 'game-portal', inSystem: true }]);
      expect(db.gameSource.findMany).not.toHaveBeenCalled();
    });
  });

  describe('summaries', () => {
    const summarized = (summary: string): proto.GameSearchData => ({ ...catan, summary });
    const summaries = (frames: proto.SearchGameResult[]) =>
      frames.filter((frame) => frame.status === RESULT).map((frame) => frame.game?.summary);

    it("sends each result's summary as Markdown, converted from its DataGateway's content format", async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ searchResults: [summarized('[b]Trade[/b] wisely')] }), undefined, {
          contentFormat: ContentFormat.BBCode,
        })
        .register(
          'html',
          new InMemoryGatewayDriver({ searchResults: [summarized('<p>Trade <i>wisely</i></p>')] }),
          undefined,
          {
            contentFormat: ContentFormat.Html,
          },
        );

      const frames = await collect(service.searchGames(searchRequest()));

      expect(summaries(frames.filter((frame) => frame.gatewayId === 'bgg'))).toEqual(['**Trade** wisely']);
      expect(summaries(frames.filter((frame) => frame.gatewayId === 'html'))).toEqual(['Trade *wisely*']);
    });

    it('converts the summary of a DataGateway that declared no content format as plain text', async () => {
      registry.register(
        'bgg',
        new InMemoryGatewayDriver({ searchResults: [summarized('#1 <b>pick</b>')] }),
        undefined,
        {
          contentFormat: null,
        },
      );

      const frames = await collect(service.searchGames(searchRequest()));

      expect(summaries(frames)).toEqual([String.raw`\#1 \<b>pick\</b>`]);
    });

    it('caches summaries as the DataGateway sent them, and converts them by the content format it declares when replayed', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [summarized('<b>Trade</b>')] }));
      const live = await collect(service.searchGames(searchRequest()));

      registry.register('bgg', new InMemoryGatewayDriver(), undefined, { contentFormat: ContentFormat.Html });
      const replay = await collect(service.searchGames(searchRequest()));

      expect(cache.set).toHaveBeenCalledWith(expect.any(String), [summarized('<b>Trade</b>')], expect.any(Number));
      expect(summaries(live)).toEqual([String.raw`\<b>Trade\</b>`]);
      expect(summaries(replay)).toEqual(['**Trade**']);
    });

    it("sends an expansion's summary as Markdown too", async () => {
      registry.register(
        'bgg',
        new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [summarized('<i>More</i> players')] } }),
        undefined,
        { contentFormat: ContentFormat.Html },
      );

      const frames = await collect(
        service.fetchExpansions({ correlationId: 'corr-3', gatewayId: 'bgg', baseExternalId: '13' }),
      );

      expect(summaries(frames)).toEqual(['*More* players']);
    });

    it('sends a result with no summary without one', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ searchResults: [catan] }), undefined, {
        contentFormat: ContentFormat.Html,
      });

      const frames = await collect(service.searchGames(searchRequest()));

      expect(summaries(frames)).toEqual([undefined]);
    });
  });

  describe('fetchGame', () => {
    const catanData = { externalId: '13', title: 'Catan' } as unknown as proto.GameData;

    const fetchRequest = (gatewayId: string, externalId: string): proto.CoordinatorFetchGameRequest => ({
      correlationId: 'corr-2',
      gatewayId,
      externalId,
    });

    it('returns the gateway’s game, attributed to that gateway', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ games: [catanData] }));

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(response).toEqual({ correlationId: 'corr-2', gatewayId: 'bgg', status: RESULT, game: catanData });
    });

    // An Admin can follow this line while the server runs (#876).
    it('logs that a DataGateway answered, without the game it sent (#876)', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      registry.register('bgg', new InMemoryGatewayDriver({ games: [catanData] }));

      try {
        const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

        expect(response.game).toEqual(catanData);
        expect(debug).toHaveBeenCalledWith(`Received fetchGame response from DataGateway bgg with status ${RESULT}`);
        expect(JSON.stringify(debug.mock.calls)).not.toContain('Catan');
      } finally {
        debug.mockRestore();
      }
    });

    it('passes a gateway’s clean not-found through as its NOT_FOUND answer (#970)', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ games: [catanData] }));

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '999')));

      expect(response).toEqual({
        correlationId: 'corr-2',
        gatewayId: 'bgg',
        status: NOT_FOUND,
        message: 'No game found for externalId 999',
      });
    });

    // A DataGateway that can't be resolved answers UNAVAILABLE, as the
    // expansions and family lists answer it, so a caller reads it the same
    // way on every route (#1450).
    it('answers an unreachable DataGateway as UNAVAILABLE instead of failing the stream', async () => {
      const response = await lastValueFrom(service.fetchGame(fetchRequest('steam', '13')));

      expect(response).toEqual({
        correlationId: 'corr-2',
        gatewayId: 'steam',
        status: UNAVAILABLE,
        message: 'DataGateway steam is not connected',
      });
    });

    it('answers a DataGateway that may not fetch as UNAVAILABLE, saying why', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ games: [catanData] }), [DataGatewayCapability.Search]);

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(response).toEqual({
        correlationId: 'corr-2',
        gatewayId: 'bgg',
        status: UNAVAILABLE,
        message: `DataGateway bgg doesn't declare Fetch`,
      });
    });

    it('answers ERROR, not UNAVAILABLE, for a DataGateway whose call fails once it’s asked', async () => {
      registry.register(
        'bgg',
        Object.assign(new InMemoryGatewayDriver({ games: [catanData] }), {
          fetchGame: () => {
            throw new Error('driver broke');
          },
        }),
      );

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(response).toEqual({ correlationId: 'corr-2', gatewayId: 'bgg', status: ERROR, message: 'driver broke' });
    });

    it('answers a failing gateway with an ERROR response carrying the failure', async () => {
      const failing = new InMemoryGatewayDriver({ games: [catanData] });
      failing.failWith(new Error('upstream exploded'));
      registry.register('bgg', failing);

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(response).toEqual(expect.objectContaining({ status: ERROR, message: 'upstream exploded' }));
    });

    // A user is waiting on screen for the coordinator's one-game fetch (#925).
    it('asks the DataGateway as live traffic', async () => {
      const bgg = new InMemoryGatewayDriver({ games: [catanData] });
      registry.register('bgg', bgg);
      const fetched = jest.spyOn(bgg, 'fetchGame');

      await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(fetched).toHaveBeenCalledWith(
        expect.objectContaining({ trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE }),
      );
    });

    it('relays a throttled answer with the milliseconds to wait', async () => {
      registry.register(
        'bgg',
        Object.assign(new InMemoryGatewayDriver(), {
          fetchGame: () => from([{ correlationId: 'corr-2', status: RATE_LIMITED, retryAfterMs: 30_000 }]),
        }),
      );

      const response = await lastValueFrom(service.fetchGame(fetchRequest('bgg', '13')));

      expect(response).toEqual({
        correlationId: 'corr-2',
        gatewayId: 'bgg',
        status: RATE_LIMITED,
        retryAfterMs: 30_000,
      });
    });

    it('resolves the gateway on every subscription, so a retry reaches a reconnected driver', async () => {
      const fetch$ = service.fetchGame(fetchRequest('bgg', '13'));
      await lastValueFrom(fetch$);

      registry.register('bgg', new InMemoryGatewayDriver({ games: [catanData] }));
      const retried = await lastValueFrom(fetch$);

      expect(registry.resolved).toEqual(['bgg', 'bgg']);
      expect(retried).toEqual(expect.objectContaining({ status: RESULT, game: catanData }));
    });
  });

  // Linking an upstream account by username asks one DataGateway whether the
  // account exists (#1226).
  describe('findUpstreamAccount', () => {
    const ada: proto.UpstreamAccountData = {
      externalId: 'Ada',
      displayName: 'Ada',
      profileUrl: 'https://boardgamegeek.com/user/Ada',
    };

    const findRequest = (gatewayId: string, username: string): proto.CoordinatorFindUpstreamAccountRequest => ({
      correlationId: 'corr-4',
      gatewayId,
      username,
    });

    it('returns the account the DataGateway found, attributed to that DataGateway', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } }));

      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada')));

      expect(response).toEqual({ correlationId: 'corr-4', gatewayId: 'bgg', status: RESULT, account: ada });
    });

    it('passes a username nobody has through as NOT_FOUND', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } }));

      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'nobody')));

      expect(response).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      });
    });

    it('asks by external id when the request names one', async () => {
      const bgg = new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } });
      registry.register('bgg', bgg);
      const found = jest.spyOn(bgg, 'findUpstreamAccount');

      const response = await lastValueFrom(
        service.findUpstreamAccount({ correlationId: 'corr-4', gatewayId: 'bgg', externalId: 'Ada' }),
      );

      expect(response).toEqual(expect.objectContaining({ status: RESULT, account: ada }));
      expect(found).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'Ada' }));
      expect(found.mock.calls[0]?.[0]).not.toHaveProperty('username');
    });

    // A user is waiting on screen for the lookup (#1226).
    it('asks the DataGateway as live traffic', async () => {
      const bgg = new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } });
      registry.register('bgg', bgg);
      const found = jest.spyOn(bgg, 'findUpstreamAccount');

      await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada')));

      expect(found).toHaveBeenCalledWith({
        correlationId: 'corr-4',
        username: 'ada',
        trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      });
    });

    it('relays a throttled answer with the milliseconds to wait', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ throttledUpstreamAccountKeys: { ada: 30_000 } }));

      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada')));

      expect(response).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: RATE_LIMITED,
        retryAfterMs: 30_000,
      });
    });

    it('answers a DataGateway that may not look up upstream accounts with an ERROR response saying why', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } }), [
        DataGatewayCapability.Search,
      ]);

      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada')));

      expect(response).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: ERROR,
        message: `DataGateway bgg doesn't declare FindUpstreamAccount`,
      });
    });

    it('answers an unreachable DataGateway with an ERROR response instead of failing the stream', async () => {
      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('steam', 'ada')));

      expect(response).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'steam',
        status: ERROR,
        message: 'No connection established for gateway steam.',
      });
    });

    it('answers a failing DataGateway with an ERROR response carrying the failure', async () => {
      const failing = new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } });
      failing.failWith(new Error('upstream exploded'));
      registry.register('bgg', failing);

      const response = await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada')));

      expect(response).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: ERROR,
        message: 'upstream exploded',
      });
    });

    // A driver's error may quote the username, which is the user's personal
    // data (#1226), so the log names the failure by its kind and code only.
    it('logs a failed lookup by the error’s name and gRPC code, never its message', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const failing = new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } });
      failing.failWith(Object.assign(new TypeError('no user named ada-lovelace'), { code: 13 }));
      registry.register('bgg', failing);

      try {
        await lastValueFrom(service.findUpstreamAccount(findRequest('bgg', 'ada-lovelace')));

        const logged = error.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
        expect(logged).toContain('DataGateway bgg');
        expect(logged).toContain('TypeError');
        expect(logged).toContain('13');
        expect(logged).not.toContain('ada-lovelace');
      } finally {
        error.mockRestore();
      }
    });

    // Over gRPC the request's oneof carries one key; in-process both fields
    // may be present, and an empty one names no key (#1226).
    it('asks by the key the request names, as the contract reads it: an empty username is none', async () => {
      const bgg = new InMemoryGatewayDriver({ upstreamAccountsByUsername: { ada } });
      registry.register('bgg', bgg);
      const found = jest.spyOn(bgg, 'findUpstreamAccount');

      const response = await lastValueFrom(
        service.findUpstreamAccount({ correlationId: 'corr-4', gatewayId: 'bgg', username: '', externalId: 'Ada' }),
      );

      expect(response).toEqual(expect.objectContaining({ status: RESULT, account: ada }));
      expect(found.mock.calls[0]?.[0]).toEqual({
        correlationId: 'corr-4',
        externalId: 'Ada',
        trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      });
    });
  });

  describe('fetchExpansions', () => {
    const seafarers = searchHit('325', 'Catan: Seafarers');

    /** Asks one DataGateway by the base game's external ID there, as the API does once per DataGateway link (#1067). */
    const expansionsRequest: proto.CoordinatorFetchExpansionsRequest = {
      correlationId: 'corr-3',
      gatewayId: 'bgg',
      baseExternalId: '13',
    };

    it('asks the named DataGateway for expansions of the external ID it was given', async () => {
      registry
        .register('bgg', new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [seafarers] } }))
        .register('igdb', new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [halo] } }));
      imported.set('bgg:325', 'game-seafarers');

      const frames = await collect(service.fetchExpansions(expansionsRequest));

      // The coordinator no longer reads a game's DataGateway links: it has no
      // actor to check a read of the game against, so the API does (#1067).
      expect(db.gameSource.findMany).not.toHaveBeenCalled();
      expect(registry.resolved).toEqual(['bgg']);
      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: RESULT,
          game: seafarers,
          inSystem: true,
          gameId: 'game-seafarers',
        },
        { correlationId: 'corr-3', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
    });

    // A user is waiting on screen for the expansion list (#925).
    it('asks the DataGateway as live traffic', async () => {
      const bgg = new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [seafarers] } });
      registry.register('bgg', bgg);
      const fetched = jest.spyOn(bgg, 'fetchExpansions');

      await collect(service.fetchExpansions(expansionsRequest));

      expect(fetched).toHaveBeenCalledWith(
        expect.objectContaining({ trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE }),
      );
    });

    it('reports a DataGateway it cannot reach as UNAVAILABLE rather than as having no expansions', async () => {
      const frames = await collect(service.fetchExpansions(expansionsRequest));

      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: 'DataGateway bgg is not connected',
        },
      ]);
    });

    it('reports a DataGateway that may not fetch expansions as UNAVAILABLE, saying why', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [seafarers] } }), [
        DataGatewayCapability.Search,
        DataGatewayCapability.Fetch,
      ]);

      const frames = await collect(service.fetchExpansions(expansionsRequest));

      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: `DataGateway bgg doesn't declare FetchExpansions`,
        },
      ]);
    });

    it('relays a DataGateway’s non-result frames with their message and retry hint', async () => {
      registry.register(
        'bgg',
        scriptedDriver({
          fetchExpansions: [
            { correlationId: 'corr-3', status: RATE_LIMITED, message: 'slow down', retryAfterMs: 30_000 },
          ],
        }),
      );

      const frames = await collect(service.fetchExpansions(expansionsRequest));

      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: RATE_LIMITED,
          message: 'slow down',
          retryAfterMs: 30_000,
        },
      ]);
    });

    // An expansion list reads a DataGateway's frames as a search does (#1067):
    // the two paths share one mapping, so neither relays what the other drops.
    it('drops a RESULT frame that carries no game, as search does', async () => {
      registry.register(
        'bgg',
        scriptedDriver({
          fetchExpansions: [
            { correlationId: 'corr-3', status: RESULT },
            { correlationId: 'corr-3', status: SOURCE_DONE },
          ],
        }),
      );

      const frames = await collect(service.fetchExpansions(expansionsRequest));

      expect(frames).toEqual([{ correlationId: 'corr-3', gatewayId: 'bgg', status: SOURCE_DONE }]);
    });

    it('reports a frame whose status it does not recognize as an ERROR, as search does', async () => {
      registry.register('bgg', scriptedDriver({ fetchExpansions: [{ correlationId: 'corr-3', status: UNSPECIFIED }] }));

      const frames = await collect(service.fetchExpansions(expansionsRequest));

      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: ERROR,
          message: 'Unknown status RESULT_STATUS_UNSPECIFIED',
        },
      ]);
    });
  });

  /**
   * #1067. An expansion list is cached for 5 minutes, as a search's results
   * are: the quick look asks for it each time it opens, and BGG spends one
   * upstream call per 20 expansions on every uncached read.
   */
  describe('fetchExpansions cache', () => {
    const seafarers = searchHit('325', 'Catan: Seafarers');

    const expansionsRequest = (
      overrides: Partial<proto.CoordinatorFetchExpansionsRequest> = {},
    ): proto.CoordinatorFetchExpansionsRequest => ({
      correlationId: 'corr-3',
      gatewayId: 'bgg',
      baseExternalId: '13',
      searchLanguage: 'en',
      ...overrides,
    });

    /** A DataGateway that lists Seafarers and says it's done, as BGG and IGDB do; `asked` counts its calls. */
    const listingSeafarers = () => {
      const driver = scriptedDriver({
        fetchExpansions: [
          { correlationId: 'corr-3', status: RESULT, game: seafarers },
          { correlationId: 'corr-3', status: SOURCE_DONE },
        ],
      });
      const asked = jest.spyOn(driver, 'fetchExpansions');

      return { driver, asked };
    };

    it('answers a completed expansion list from the cache without asking the DataGateway again', async () => {
      const { driver, asked } = listingSeafarers();
      registry.register('bgg', driver);

      const live = await collect(service.fetchExpansions(expansionsRequest()));
      const fromCache = await collect(service.fetchExpansions(expansionsRequest()));

      expect(asked).toHaveBeenCalledTimes(1);
      expect(fromCache).toEqual(live);
      expect(fromCache).toEqual([
        expect.objectContaining({ gatewayId: 'bgg', status: RESULT, game: seafarers }),
        { correlationId: 'corr-3', gatewayId: 'bgg', status: SOURCE_DONE },
      ]);
    });

    // The reference driver ends its list with SOURCE_DONE as BGG and IGDB do,
    // so a DataGateway built on it has its lists cached too (#1778).
    it('caches an expansion list from the in-memory reference driver', async () => {
      const bgg = new InMemoryGatewayDriver({ expansionsByBaseExternalId: { '13': [seafarers] } });
      registry.register('bgg', bgg);
      const asked = jest.spyOn(bgg, 'fetchExpansions');

      await collect(service.fetchExpansions(expansionsRequest()));
      await collect(service.fetchExpansions(expansionsRequest()));

      expect(cache.set).toHaveBeenCalledWith(
        `bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('en')}::`,
        [seafarers],
        expect.any(Number),
      );
      expect(asked).toHaveBeenCalledTimes(1);
    });

    // The two empty slots are limit and offset, so a later paged request is
    // never answered with the first page from the cache (#1067, #1092).
    it('keys the cache by DataGateway, external ID and search language, with empty paging slots', async () => {
      registry.register('bgg', listingSeafarers().driver);

      await collect(service.fetchExpansions(expansionsRequest()));
      await collect(service.fetchExpansions(expansionsRequest({ searchLanguage: 'de' })));

      expect(cache.set).toHaveBeenCalledWith(
        `bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('en')}::`,
        [seafarers],
        5 * 60 * 1000,
      );
      expect(cache.get).toHaveBeenCalledWith(`bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('de')}::`);
      expect(cache.set).toHaveBeenCalledWith(
        `bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('de')}::`,
        [seafarers],
        5 * 60 * 1000,
      );
    });

    it('keys a long external ID and search language no longer than a short one (#1969)', async () => {
      registry.register('bgg', listingSeafarers().driver);

      await collect(
        service.fetchExpansions(
          expansionsRequest({ baseExternalId: 'x'.repeat(100_000), searchLanguage: 'y'.repeat(100_000) }),
        ),
      );

      const [[key]] = cache.get.mock.calls;
      expect(key.length).toBeLessThan(512);
    });

    it('does not cache a list the DataGateway reported a problem in', async () => {
      registry.register(
        'bgg',
        scriptedDriver({
          fetchExpansions: [
            { correlationId: 'corr-3', status: RESULT, game: seafarers },
            { correlationId: 'corr-3', status: RATE_LIMITED, message: 'slow down', retryAfterMs: 30_000 },
            { correlationId: 'corr-3', status: SOURCE_DONE },
          ],
        }),
      );

      await collect(service.fetchExpansions(expansionsRequest()));

      expect(cache.set).not.toHaveBeenCalled();
    });

    it('marks an expansion imported since the list was cached', async () => {
      const { driver, asked } = listingSeafarers();
      registry.register('bgg', driver);
      await collect(service.fetchExpansions(expansionsRequest()));

      imported.set('bgg:325', 'game-seafarers');
      const fromCache = await collect(service.fetchExpansions(expansionsRequest()));

      expect(asked).toHaveBeenCalledTimes(1);
      expect(fromCache).toContainEqual(
        expect.objectContaining({ game: seafarers, inSystem: true, gameId: 'game-seafarers' }),
      );
    });

    it('answers UNAVAILABLE, not the cached list, once the DataGateway may no longer fetch expansions', async () => {
      registry.register('bgg', listingSeafarers().driver);
      await collect(service.fetchExpansions(expansionsRequest()));
      expect(cache.set).toHaveBeenCalledWith(
        `bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('en')}::`,
        [seafarers],
        expect.any(Number),
      );

      registry.register('bgg', listingSeafarers().driver, [DataGatewayCapability.Search, DataGatewayCapability.Fetch]);
      cache.get.mockClear();
      const frames = await collect(service.fetchExpansions(expansionsRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-3',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: `DataGateway bgg doesn't declare FetchExpansions`,
        },
      ]);
      expect(cache.get).not.toHaveBeenCalled();
    });

    // Rows replay in the order the DataGateway sent them, though their
    // catalog lookups finish in another order (#1450).
    it('replays an expansion list in the order the DataGateway sent it', async () => {
      const games = Array.from({ length: 12 }, (_, i) => searchHit(String(400 + i), `Expansion ${i}`));
      registry.register(
        'bgg',
        scriptedDriver({
          fetchExpansions: [
            ...games.map((game): proto.GatewaySearchResult => ({ correlationId: 'corr-3', status: RESULT, game })),
            { correlationId: 'corr-3', status: SOURCE_DONE },
          ],
        }),
      );
      await collect(service.fetchExpansions(expansionsRequest()));

      // The first rows' lookups are the slowest.
      db.gameSource.findUnique.mockImplementation((async ({ where }: SourceLookup) => {
        await delay(412 - Number(where.gatewayId_externalId.externalId));
        return null;
      }) as never);
      const fromCache = await collect(service.fetchExpansions(expansionsRequest()));

      expect(fromCache.map((frame) => frame.game?.externalId)).toEqual([
        ...games.map((game) => game.externalId),
        undefined,
      ]);
    });

    it('asks the DataGateway when the cache read fails', async () => {
      const { driver, asked } = listingSeafarers();
      registry.register('bgg', driver);
      cache.get.mockRejectedValueOnce(new Error('redis down'));

      const frames = await collect(service.fetchExpansions(expansionsRequest()));

      expect(cache.get).toHaveBeenCalledWith(`bge:expansions:bgg:${hashedKeyPart('13')}:${hashedKeyPart('en')}::`);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(frames).toContainEqual(expect.objectContaining({ status: RESULT, game: seafarers }));
    });
  });

  /**
   * #1450. A family's games are asked for a page at a time, and each page is
   * cached for 5 minutes, as an expansion list is. The family's total rides on
   * the SOURCE_DONE frame, live and on replay.
   */
  describe('fetchFamilyGames', () => {
    const catanJunior = searchHit('29368', 'Catan Junior');
    const starfarers = searchHit('3972', 'Catan: Starfarers');

    const familyRequest = (
      overrides: Partial<proto.CoordinatorFetchFamilyGamesRequest> = {},
    ): proto.CoordinatorFetchFamilyGamesRequest => ({
      correlationId: 'corr-4',
      gatewayId: 'bgg',
      familyExternalId: '3',
      searchLanguage: 'en',
      limit: 20,
      offset: 0,
      ...overrides,
    });

    /** A DataGateway that sends `frames` for any family; `asked` counts its calls. */
    const answering = (frames: proto.GatewaySearchResult[]) => {
      const driver = scriptedDriver({ fetchFamilyGames: frames });
      const asked = jest.spyOn(driver, 'fetchFamilyGames');

      return { driver, asked };
    };

    /** Two of the family's 37 games, then SOURCE_DONE with the total, as BGG and IGDB answer. */
    const twoOf37 = (): proto.GatewaySearchResult[] => [
      { correlationId: 'corr-4', status: RESULT, game: catanJunior },
      { correlationId: 'corr-4', status: RESULT, game: starfarers },
      { correlationId: 'corr-4', status: SOURCE_DONE, total: 37 },
    ];

    it('sends the page’s games, then SOURCE_DONE with the family’s total, and caches the page', async () => {
      registry.register('bgg', answering(twoOf37()).driver);
      imported.set('bgg:29368', 'game-junior');

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-4',
          gatewayId: 'bgg',
          status: RESULT,
          game: catanJunior,
          inSystem: true,
          gameId: 'game-junior',
        },
        { correlationId: 'corr-4', gatewayId: 'bgg', status: RESULT, game: starfarers, inSystem: false },
        { correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 37 },
      ]);
      expect(cache.set).toHaveBeenCalledWith(
        `bge:families:bgg:${hashedKeyPart('3')}:${hashedKeyPart('en')}:20:0`,
        { games: [catanJunior, starfarers], total: 37 },
        5 * 60 * 1000,
      );
    });

    // A user is waiting on screen for the list (#925).
    it('asks the DataGateway for the family’s page as live traffic', async () => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);

      await collect(service.fetchFamilyGames(familyRequest({ limit: 5, offset: 10 })));

      expect(asked).toHaveBeenCalledWith({
        correlationId: 'corr-4',
        familyExternalId: '3',
        searchLanguage: 'en',
        limit: 5,
        offset: 10,
        trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      });
    });

    it('replays a page from the cache with its total, without asking the DataGateway again', async () => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);

      const live = await collect(service.fetchFamilyGames(familyRequest()));
      const fromCache = await collect(service.fetchFamilyGames(familyRequest()));

      expect(asked).toHaveBeenCalledTimes(1);
      expect(fromCache).toEqual(live);
      expect(fromCache.at(-1)).toEqual({ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 37 });
    });

    it('marks a game imported since the page was cached', async () => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);
      await collect(service.fetchFamilyGames(familyRequest()));

      imported.set('bgg:3972', 'game-starfarers');
      const fromCache = await collect(service.fetchFamilyGames(familyRequest()));

      expect(asked).toHaveBeenCalledTimes(1);
      expect(fromCache).toContainEqual(
        expect.objectContaining({ game: starfarers, inSystem: true, gameId: 'game-starfarers' }),
      );
    });

    it('asks the DataGateway again for another page, search language or family', async () => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);

      await collect(service.fetchFamilyGames(familyRequest()));
      await collect(service.fetchFamilyGames(familyRequest({ offset: 20 })));
      await collect(service.fetchFamilyGames(familyRequest({ limit: 10 })));
      await collect(service.fetchFamilyGames(familyRequest({ searchLanguage: 'de' })));
      await collect(service.fetchFamilyGames(familyRequest({ familyExternalId: '4' })));

      expect(asked).toHaveBeenCalledTimes(5);
    });

    // IGDB's family ids carry their kind (#1395), so the id is hashed into
    // the key rather than splitting it at the colon. A search language that
    // wasn't sent leaves its slot empty.
    it('keys the cache by DataGateway, hashed family ID, search language, limit and offset', async () => {
      registry.register('igdb', answering(twoOf37()).driver);

      await collect(
        service.fetchFamilyGames(
          familyRequest({ gatewayId: 'igdb', familyExternalId: 'franchise:12', searchLanguage: undefined, offset: 20 }),
        ),
      );

      expect(cache.get).toHaveBeenCalledWith(`bge:families:igdb:${hashedKeyPart('franchise:12')}::20:20`);
    });

    it('keys a long family ID and search language no longer than a short one (#1969)', async () => {
      registry.register('bgg', answering(twoOf37()).driver);

      await collect(
        service.fetchFamilyGames(
          familyRequest({ familyExternalId: 'x'.repeat(100_000), searchLanguage: 'y'.repeat(100_000) }),
        ),
      );

      const [[key]] = cache.get.mock.calls;
      expect(key.length).toBeLessThan(512);
    });

    it('answers a family with a total of 0 with that total, live and on replay, not without one', async () => {
      const { driver, asked } = answering([{ correlationId: 'corr-4', status: SOURCE_DONE, total: 0 }]);
      registry.register('bgg', driver);

      const live = await collect(service.fetchFamilyGames(familyRequest()));
      const fromCache = await collect(service.fetchFamilyGames(familyRequest()));

      // Tested against undefined, not for truthiness: 0 says the family is
      // empty, and no total says its size is unknown (#1450).
      expect(live).toEqual([{ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 0 }]);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(fromCache).toEqual([{ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 0 }]);
    });

    it('replays a page the DataGateway sent no total for without one', async () => {
      registry.register(
        'bgg',
        answering([
          { correlationId: 'corr-4', status: RESULT, game: catanJunior },
          { correlationId: 'corr-4', status: SOURCE_DONE },
        ]).driver,
      );

      await collect(service.fetchFamilyGames(familyRequest()));
      const fromCache = await collect(service.fetchFamilyGames(familyRequest()));

      expect(cache.set).toHaveBeenCalledWith(
        `bge:families:bgg:${hashedKeyPart('3')}:${hashedKeyPart('en')}:20:0`,
        { games: [catanJunior] },
        5 * 60 * 1000,
      );
      expect(fromCache.at(-1)).toEqual({ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE });
    });

    // A page past the end is an empty page with the total still set, never
    // an error (#1450). Not caching it keeps a sweep of offsets from filling
    // the cache with empty pages. An offset equal to the total is the first
    // offset past the end.
    it.each([
      ['past the total', 40],
      ['at the total', 37],
    ])('answers a page %s with no games and the total, and doesn’t cache it', async (_, offset) => {
      const { driver, asked } = answering([{ correlationId: 'corr-4', status: SOURCE_DONE, total: 37 }]);
      registry.register('bgg', driver);

      const frames = await collect(service.fetchFamilyGames(familyRequest({ offset })));
      await collect(service.fetchFamilyGames(familyRequest({ offset })));

      expect(frames).toEqual([{ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 37 }]);
      expect(cache.set).not.toHaveBeenCalled();
      expect(asked).toHaveBeenCalledTimes(2);
    });

    // With no total, an empty page after the first is taken to be past the
    // end, so a sweep of offsets fills the cache no more than with one (#1450).
    it('doesn’t cache an empty page after the first that the DataGateway sent no total for', async () => {
      const { driver, asked } = answering([{ correlationId: 'corr-4', status: SOURCE_DONE }]);
      registry.register('bgg', driver);

      const frames = await collect(service.fetchFamilyGames(familyRequest({ offset: 40 })));
      await collect(service.fetchFamilyGames(familyRequest({ offset: 40 })));

      expect(frames).toEqual([{ correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE }]);
      expect(cache.set).not.toHaveBeenCalled();
      expect(asked).toHaveBeenCalledTimes(2);
    });

    it('caches a page after the first that the DataGateway sent games and no total for', async () => {
      registry.register(
        'bgg',
        answering([
          { correlationId: 'corr-4', status: RESULT, game: catanJunior },
          { correlationId: 'corr-4', status: SOURCE_DONE },
        ]).driver,
      );

      await collect(service.fetchFamilyGames(familyRequest({ offset: 40 })));

      expect(cache.set).toHaveBeenCalledWith(
        `bge:families:bgg:${hashedKeyPart('3')}:${hashedKeyPart('en')}:20:40`,
        { games: [catanJunior] },
        5 * 60 * 1000,
      );
    });

    it('caches the last page, whose offset is below the total', async () => {
      registry.register(
        'bgg',
        answering([
          { correlationId: 'corr-4', status: RESULT, game: catanJunior },
          { correlationId: 'corr-4', status: SOURCE_DONE, total: 37 },
        ]).driver,
      );

      await collect(service.fetchFamilyGames(familyRequest({ offset: 36 })));

      expect(cache.set).toHaveBeenCalledWith(
        `bge:families:bgg:${hashedKeyPart('3')}:${hashedKeyPart('en')}:20:36`,
        { games: [catanJunior], total: 37 },
        5 * 60 * 1000,
      );
    });

    // A replayed page sends its rows in the order the live answer did, though
    // their catalog lookups finish in another order, so a client paging the
    // list doesn't see it shuffle (#1450).
    it('replays a page’s rows in the order the DataGateway sent them', async () => {
      const games = Array.from({ length: 12 }, (_, i) => searchHit(String(100 + i), `Game ${i}`));
      registry.register(
        'bgg',
        answering([
          ...games.map((game): proto.GatewaySearchResult => ({ correlationId: 'corr-4', status: RESULT, game })),
          { correlationId: 'corr-4', status: SOURCE_DONE, total: 12 },
        ]).driver,
      );
      await collect(service.fetchFamilyGames(familyRequest()));

      // The first rows' lookups are the slowest.
      db.gameSource.findUnique.mockImplementation((async ({ where }: SourceLookup) => {
        await delay(112 - Number(where.gatewayId_externalId.externalId));
        return null;
      }) as never);
      const fromCache = await collect(service.fetchFamilyGames(familyRequest()));

      expect(fromCache.map((frame) => frame.game?.externalId)).toEqual([
        ...games.map((game) => game.externalId),
        undefined,
      ]);
    });

    it('does not cache a page the DataGateway reported a problem in', async () => {
      registry.register(
        'bgg',
        answering([
          { correlationId: 'corr-4', status: RESULT, game: catanJunior },
          { correlationId: 'corr-4', status: RATE_LIMITED, message: 'slow down', retryAfterMs: 30_000 },
          { correlationId: 'corr-4', status: SOURCE_DONE, total: 37 },
        ]).driver,
      );

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames).toContainEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: RATE_LIMITED,
        message: 'slow down',
        retryAfterMs: 30_000,
      });
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('does not cache a page that ends in ERROR', async () => {
      registry.register(
        'bgg',
        answering([
          { correlationId: 'corr-4', status: RESULT, game: catanJunior },
          { correlationId: 'corr-4', status: ERROR, message: 'upstream broke' },
        ]).driver,
      );

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames.at(-1)).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: ERROR,
        message: 'upstream broke',
      });
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('answers ERROR, and caches nothing, when the DataGateway’s stream fails', async () => {
      const driver = Object.assign(new InMemoryGatewayDriver(), {
        fetchFamilyGames: () =>
          concat(
            of<proto.GatewaySearchResult>({ correlationId: 'corr-4', status: RESULT, game: catanJunior }),
            throwError(() => new Error('stream reset')),
          ),
      });
      registry.register('bgg', driver);

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames.at(-1)).toEqual({
        correlationId: 'corr-4',
        gatewayId: 'bgg',
        status: ERROR,
        message: 'stream reset',
      });
      expect(cache.set).not.toHaveBeenCalled();
    });

    // gRPC is the coordinator's own trust boundary, and a plugin DataGateway
    // gets whatever paging it's sent, so the coordinator checks it itself.
    it.each([
      ['a limit of 0', { limit: 0 }],
      ['a limit of 51', { limit: 51 }],
      ['a fractional limit', { limit: 1.5 }],
      ['an offset of -1', { offset: -1 }],
      ['an offset of 100001', { offset: 100_001 }],
    ])('answers ERROR for %s without asking the DataGateway', async (_, paging) => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);

      const frames = await collect(service.fetchFamilyGames(familyRequest(paging)));

      expect(frames).toEqual([
        expect.objectContaining({
          correlationId: 'corr-4',
          gatewayId: 'bgg',
          status: ERROR,
          message: expect.any(String),
        }),
      ]);
      expect(asked).not.toHaveBeenCalled();
      expect(registry.resolved).toEqual([]);
    });

    it.each([
      ['a limit of 1 and an offset of 0', { limit: 1, offset: 0 }],
      ['a limit of 50 and an offset of 100000', { limit: 50, offset: 100_000 }],
    ])('asks the DataGateway for %s', async (_, paging) => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);

      await collect(service.fetchFamilyGames(familyRequest(paging)));

      expect(asked).toHaveBeenCalledWith(expect.objectContaining(paging));
    });

    it('answers UNAVAILABLE, saying why, for a DataGateway that may not list a family’s games', async () => {
      registry.register('bgg', answering(twoOf37()).driver, [
        DataGatewayCapability.Search,
        DataGatewayCapability.Fetch,
        DataGatewayCapability.FetchExpansions,
      ]);

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-4',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: `DataGateway bgg doesn't declare FetchFamilyGames`,
        },
      ]);
    });

    it('answers UNAVAILABLE for a DataGateway it cannot reach, not as a family with no games', async () => {
      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames).toEqual([
        {
          correlationId: 'corr-4',
          gatewayId: 'bgg',
          status: UNAVAILABLE,
          message: 'DataGateway bgg is not connected',
        },
      ]);
    });

    it('answers UNAVAILABLE, not the cached page, once the DataGateway may no longer list a family’s games', async () => {
      registry.register('bgg', answering(twoOf37()).driver);
      await collect(service.fetchFamilyGames(familyRequest()));

      registry.register('bgg', answering(twoOf37()).driver, [DataGatewayCapability.Search]);
      cache.get.mockClear();
      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(frames).toEqual([expect.objectContaining({ status: UNAVAILABLE })]);
      expect(cache.get).not.toHaveBeenCalled();
    });

    it('asks the DataGateway when the cache read fails', async () => {
      const { driver, asked } = answering(twoOf37());
      registry.register('bgg', driver);
      cache.get.mockRejectedValueOnce(new Error('redis down'));

      const frames = await collect(service.fetchFamilyGames(familyRequest()));

      expect(asked).toHaveBeenCalledTimes(1);
      expect(frames.at(-1)).toEqual(expect.objectContaining({ status: SOURCE_DONE, total: 37 }));
    });

    it('pages a family from the in-memory reference driver, with its total', async () => {
      registry.register('bgg', new InMemoryGatewayDriver({ families: { '3': [catan, catanJunior, starfarers] } }));

      const frames = await collect(service.fetchFamilyGames(familyRequest({ limit: 1, offset: 1 })));

      expect(frames).toEqual([
        { correlationId: 'corr-4', gatewayId: 'bgg', status: RESULT, game: catanJunior, inSystem: false },
        { correlationId: 'corr-4', gatewayId: 'bgg', status: SOURCE_DONE, total: 3 },
      ]);
    });
  });
});
