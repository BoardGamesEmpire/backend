import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { firstValueFrom, lastValueFrom, toArray } from 'rxjs';
import { OPERATIONS } from './operations.js';

export interface DataGatewayDriverContractContext {
  /**
   * The operations the driver serves. Its `describe` must declare exactly
   * these, and only their cases run.
   */
  capabilities: proto.Capability[];

  driver: DataGatewayDriver;

  /**
   * The search filters its search narrows by. Its `describe` must declare
   * exactly these, and a search is filtered on each.
   */
  filterableAxes: proto.SearchFilterAxis[];

  /** An externalId the driver can resolve via fetchGame. */
  knownExternalId: string;

  /**
   * A family external ID fetchFamilyGames lists games of. Required when the
   * run names FetchFamilyGames (#1450).
   */
  knownFamilyExternalId?: string;

  /**
   * A product's external ID fetchProduct resolves. Required when the run
   * names FetchProduct (#1572).
   */
  knownProductExternalId?: string;

  /**
   * A game external ID fetchProductsForGame lists products of. Required when
   * the run names FetchProductsForGame (#1572).
   */
  knownProductGameExternalId?: string;

  /**
   * A version's external ID, which fetchProduct must answer NOT_FOUND. A run
   * that knows of none leaves it out (#1572).
   */
  knownProductVersionExternalId?: string;

  /**
   * A username findUpstreamAccount finds. Required when the run names
   * FindUpstreamAccount (#1226).
   */
  knownUsername?: string;

  /**
   * A query searchProducts streams at least one RESULT frame for. Required
   * when the run names SearchProducts (#1572).
   */
  productSearchQuery?: string;

  /** A query expected to stream at least one RESULT frame. */
  searchQuery: string;

  /** An externalId the driver is guaranteed NOT to resolve. */
  unknownExternalId: string;

  /**
   * A product external ID fetchProduct is guaranteed NOT to resolve. Required
   * when the run names FetchProduct (#1572).
   */
  unknownProductExternalId?: string;

  /**
   * A username findUpstreamAccount is guaranteed NOT to find. Required when
   * the run names FindUpstreamAccount (#1226).
   */
  unknownUsername?: string;

  /**
   * The upstream the driver draws from. Its `describe` must declare exactly
   * this, and unset means it declares none (#925).
   */
  upstream?: proto.Upstream;
}

/** A filter's lists, all empty. */
const NO_LISTS = { platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [] };

/**
 * A filter naming one value on `axis`: the first its coverage lists there,
 * or, when it lists none, tabletop or a base game. On publish year, a range
 * wide enough, unknown years included, that the search query's results still
 * match it (#719). On play time, likewise: a maximum no play time exceeds,
 * unknown times included (#869). On player count, one player, unknown
 * counts included: a bound alone is one count, so no range matches every
 * game, and this one may match none of the query's results. The case checks
 * only that the search ends with SOURCE_DONE (#869). Undefined for an axis
 * the contract doesn't know.
 */
const filterOn = (
  axis: proto.SearchFilterAxis,
  coverage: proto.Coverage | undefined,
): proto.SearchFilter | undefined => {
  switch (axis) {
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE:
      return {
        platformTypes: [coverage?.platformTypes[0] ?? proto.PlatformType.PLATFORM_TYPE_TABLETOP],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
      };
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE:
      return {
        platformTypes: [],
        contentTypes: [coverage?.contentTypes[0] ?? proto.ContentType.CONTENT_TYPE_BASE_GAME],
        gameTypes: [],
        excludedGameTypes: [],
      };
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR:
      return { ...NO_LISTS, publishYear: { includeUnknown: true, min: -10000, max: 10000 } };
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT:
      return { ...NO_LISTS, playerCount: { min: 1, includeUnknown: true } };
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAY_TIME:
      return { ...NO_LISTS, playTime: { max: 2147483647, includeUnknown: true } };
    case proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE:
      return { ...NO_LISTS, gameTypes: [coverage?.gameTypes[0] ?? proto.GameType.GAME_TYPE_BOARD_GAME] };
    default:
      return undefined;
  }
};

/** Every form a DataGateway's free text can take. */
const CONTENT_FORMATS: readonly proto.ContentFormat[] = [
  proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,
  proto.ContentFormat.CONTENT_FORMAT_HTML,
  proto.ContentFormat.CONTENT_FORMAT_BBCODE,
  proto.ContentFormat.CONTENT_FORMAT_MARKDOWN,
];

/** Every upstream a cross-reference can name. */
const KNOWN_UPSTREAMS: readonly proto.Upstream[] = [
  proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
  proto.Upstream.UPSTREAM_IGDB,
  proto.Upstream.UPSTREAM_STEAM,
];

/** The filter axes that apply to a product list; a filter's other fields are ignored (#1572). */
const PRODUCT_FILTER_AXES: readonly proto.SearchFilterAxis[] = [
  proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE,
  proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE,
  proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
];

/** A filter naming only what products ignore, which would keep next to nothing if it applied (#1572). */
const IGNORED_BY_PRODUCTS: proto.SearchFilter = {
  ...NO_LISTS,
  contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
  playerCount: { min: 99, includeUnknown: false },
  playTime: { max: 1, includeUnknown: false },
};

/** Every kind a product can be. */
const PRODUCT_KINDS: readonly proto.ProductKind[] = [
  proto.ProductKind.PRODUCT_KIND_BOOK,
  proto.ProductKind.PRODUCT_KIND_ACCESSORY,
  proto.ProductKind.PRODUCT_KIND_SEALED,
  proto.ProductKind.PRODUCT_KIND_CARD_PRINTING,
  proto.ProductKind.PRODUCT_KIND_DECK,
  proto.ProductKind.PRODUCT_KIND_OTHER,
];

/** Every role a product can have for a game. */
const PRODUCT_GAME_ROLES: readonly proto.ProductGameRole[] = [
  proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS,
  proto.ProductGameRole.PRODUCT_GAME_ROLE_ADDS,
  proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS,
  proto.ProductGameRole.PRODUCT_GAME_ROLE_COMPONENT,
];

/** Every game type a product can be. */
const GAME_TYPES: readonly proto.GameType[] = [
  proto.GameType.GAME_TYPE_BOARD_GAME,
  proto.GameType.GAME_TYPE_VIDEO_GAME,
  proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
  proto.GameType.GAME_TYPE_TRADING_CARD_GAME,
  proto.GameType.GAME_TYPE_TRADITIONAL_CARD_GAME,
];

/** What a product list case asks for; `limit` is 20 and `offset` 0 unless set. */
interface ProductPageRequest {
  filter?: proto.SearchFilter;
  limit?: number;
  offset?: number;
  productKinds?: proto.ProductKind[];
}

/** One of the two operations that stream products. */
interface ProductList {
  list: (ctx: DataGatewayDriverContractContext, page: ProductPageRequest) => Promise<proto.GatewayProductResult[]>;
  name: string;
  operation: proto.Capability;
}

const searchProductList: ProductList = {
  operation: proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
  name: 'searchProducts',
  list: (ctx, { filter, limit = 20, offset = 0, productKinds = [] }) => {
    expect(ctx.productSearchQuery).toBeDefined();

    return lastValueFrom(
      ctx.driver
        .searchProducts({
          correlationId: 'contract-search-products',
          query: ctx.productSearchQuery ?? '',
          filter,
          limit,
          offset,
          productKinds,
        })
        .pipe(toArray()),
    );
  },
};

const gameProductList: ProductList = {
  operation: proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
  name: 'fetchProductsForGame',
  list: (ctx, { filter, limit = 20, offset = 0, productKinds = [] }) => {
    expect(ctx.knownProductGameExternalId).toBeDefined();

    return lastValueFrom(
      ctx.driver
        .fetchProductsForGame({
          correlationId: 'contract-game-products',
          gameExternalId: ctx.knownProductGameExternalId ?? '',
          filter,
          limit,
          offset,
          productKinds,
        })
        .pipe(toArray()),
    );
  },
};

/** The products a list sent, one for each RESULT frame. */
const productsOf = (frames: readonly proto.GatewayProductResult[]) =>
  frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT).map((frame) => frame.product);

const productIdsOf = (frames: readonly proto.GatewayProductResult[]) =>
  productsOf(frames)
    .map((product) => product?.externalId)
    .sort();

/** The total a list's SOURCE_DONE carries, if it carries one. */
const totalOf = (frames: readonly proto.GatewayProductResult[]) =>
  frames.find((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE)?.total ?? undefined;

/** A product has an external id, a title and a kind other than unspecified (#1572). */
const expectWellFormedProduct = (product: proto.ProductData | proto.ProductSearchData | undefined): void => {
  expect(product?.externalId?.trim()).toBeTruthy();
  expect(product?.title?.trim()).toBeTruthy();
  expect(PRODUCT_KINDS).toContain(product?.kind ?? proto.ProductKind.PRODUCT_KIND_UNSPECIFIED);
};

/**
 * Every game link names a game and a role, and a product names each game at
 * most once (#1572). Over gRPC a repeated field with no entry may be missing.
 */
const expectWellFormedGameLinks = (
  products: readonly (proto.ProductData | proto.ProductSearchData | undefined)[],
): void => {
  for (const product of products) {
    const links = product?.gameLinks ?? [];

    for (const link of links) {
      expect(link.gameExternalId?.trim()).toBeTruthy();
      expect(PRODUCT_GAME_ROLES).toContain(link.role ?? proto.ProductGameRole.PRODUCT_GAME_ROLE_UNSPECIFIED);
    }

    expect(new Set(links.map((link) => link.gameExternalId)).size).toBe(links.length);
  }
};

type Setup = () => DataGatewayDriverContractContext | Promise<DataGatewayDriverContractContext>;
type Teardown = (ctx: DataGatewayDriverContractContext) => void | Promise<void>;

/**
 * Shared behavioral contract every `DataGatewayDriver` implementation must
 * satisfy — run it against in-process plugins, the remote gRPC adapter (with
 * a stubbed transport), and the in-memory reference alike. Mirrors the
 * storage driver contract-testing pattern.
 *
 * A DataGateway may declare any subset of the operations, so each run names
 * the ones its driver serves, and only their cases run. A case checks that
 * `describe` declares exactly those, so a driver that stops declaring one
 * fails, rather than passing that operation's cases without running them.
 *
 * Usage:
 * ```ts
 * runDataGatewayDriverContract('InMemoryGatewayDriver', () => ({
 *   driver: new InMemoryGatewayDriver({ games: [game], capabilities: [proto.Capability.CAPABILITY_FETCH] }),
 *   capabilities: [proto.Capability.CAPABILITY_FETCH],
 *   filterableAxes: [],
 *   knownExternalId: game.externalId,
 *   unknownExternalId: 'nope',
 *   searchQuery: 'catan',
 * }));
 * ```
 */
export function runDataGatewayDriverContract(description: string, setup: Setup, teardown?: Teardown): void {
  describe(`DataGatewayDriver contract: ${description}`, () => {
    let ctx: DataGatewayDriverContractContext;

    beforeEach(async () => {
      ctx = await setup();
    });

    afterEach(async () => {
      await teardown?.(ctx);
    });

    /**
     * A case for one operation, which runs only when the run names it. Jest
     * can't skip a test once it has started, so for any other operation the
     * case passes without calling it.
     */
    const itWhenDeclared = (operation: proto.Capability, name: string, test: () => Promise<void>): void => {
      it(name, async () => {
        if (ctx.capabilities.includes(operation)) {
          await test();
        }
      });
    };

    it('ping emits a single response and completes', async () => {
      const response = await lastValueFrom(ctx.driver.ping({ correlationId: 'contract-ping' }));

      expect(response).toBeDefined();
    });

    it('check reports SERVING', async () => {
      const response = await firstValueFrom(ctx.driver.check({ service: '' }));

      expect(response.status).toBe(proto.HealthCheckResponse_ServingStatus.SERVING);
    });

    it('describe answers once, declaring only operations this contract defines', async () => {
      const responses = await lastValueFrom(
        ctx.driver.describe({ correlationId: 'contract-describe' }).pipe(toArray()),
      );

      expect(responses).toHaveLength(1);
      expect(responses[0].capabilities.filter((capability) => !OPERATIONS.includes(capability))).toEqual([]);
    });

    it('describe declares exactly the operations the run names', async () => {
      const response = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-capabilities' }));

      expect(new Set(response.capabilities)).toEqual(new Set(ctx.capabilities));
    });

    it('describe declares exactly the filterable axes the run names', async () => {
      const response = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-filterable-axes' }));

      expect(new Set(response.filterableAxes)).toEqual(new Set(ctx.filterableAxes));
    });

    it('describe declares exactly the upstream the run names', async () => {
      const response = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-upstream' }));

      // Over gRPC an unset enum arrives missing, so it compares as unspecified (#925).
      expect(response.upstream ?? proto.Upstream.UPSTREAM_UNSPECIFIED).toBe(
        ctx.upstream ?? proto.Upstream.UPSTREAM_UNSPECIFIED,
      );
    });

    it('describe declares its content format as plain text, HTML, BBCode or Markdown', async () => {
      const response = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-content-format' }));

      expect(CONTENT_FORMATS).toContain(response.contentFormat);
    });

    describe('when it declares search', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_SEARCH,
        'searchGames streams at least one RESULT frame and terminates with SOURCE_DONE',
        async () => {
          const frames = await lastValueFrom(
            ctx.driver.searchGames({ correlationId: 'contract-search', query: ctx.searchQuery }).pipe(toArray()),
          );

          expect(frames.length).toBeGreaterThanOrEqual(2);
          expect(frames.some((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT && frame.game)).toBe(
            true,
          );
          expect(frames[frames.length - 1]?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        },
      );

      // Search results carry cross-references too, so "already in the game
      // catalog" can match on a search (#925).
      itWhenDeclared(
        proto.Capability.CAPABILITY_SEARCH,
        'every cross-reference on a search result names an upstream and a non-empty id',
        async () => {
          const frames = await lastValueFrom(
            ctx.driver
              .searchGames({ correlationId: 'contract-search-cross-references', query: ctx.searchQuery })
              .pipe(toArray()),
          );

          for (const crossReference of frames.flatMap((frame) => frame.game?.crossReferences ?? [])) {
            expect(KNOWN_UPSTREAMS).toContain(crossReference.upstream);
            expect(crossReference.id.trim()).not.toBe('');
          }
        },
      );

      // Narrowing isn't checked: a DataGateway may return games the filter
      // excludes, since the server removes them. A filter on one of its axes
      // must still end the search cleanly.
      itWhenDeclared(
        proto.Capability.CAPABILITY_SEARCH,
        'searchGames filtered on each declared axis terminates with SOURCE_DONE',
        async () => {
          const { coverage } = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-coverage' }));

          for (const axis of ctx.filterableAxes) {
            // An axis the contract doesn't know fails here, rather than passing untried.
            const filter = filterOn(axis, coverage);
            expect(filter).toBeDefined();

            const frames = await lastValueFrom(
              ctx.driver
                .searchGames({ correlationId: `contract-search-${axis}`, query: ctx.searchQuery, filter })
                .pipe(toArray()),
            );

            expect(frames[frames.length - 1]?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
          }
        },
      );
    });

    describe('when it declares fetch', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH,
        'fetchGame resolves a known externalId with game data',
        async () => {
          const response = await firstValueFrom(
            ctx.driver.fetchGame({ correlationId: 'contract-fetch', externalId: ctx.knownExternalId }),
          );

          expect(response.game?.externalId).toBe(ctx.knownExternalId);
        },
      );

      // A cross-reference with no upstream, or no id, can never match, and
      // an import that trusted one would link nothing (#925).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH,
        'every cross-reference names an upstream and a non-empty id',
        async () => {
          const response = await firstValueFrom(
            ctx.driver.fetchGame({ correlationId: 'contract-cross-references', externalId: ctx.knownExternalId }),
          );

          for (const crossReference of response.game?.crossReferences ?? []) {
            expect(KNOWN_UPSTREAMS).toContain(crossReference.upstream);
            expect(crossReference.id.trim()).not.toBe('');
          }
        },
      );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH,
        'fetchGame answers a clean not-found as a response, never an errored stream',
        async () => {
          // Consumers exempt healthy not-found interactions from auto-disable
          // tracking; a driver that throws here would let a handful of bad ids
          // disable a perfectly healthy DataGateway.
          const response = await firstValueFrom(
            ctx.driver.fetchGame({ correlationId: 'contract-miss', externalId: ctx.unknownExternalId }),
          );

          expect(response.game).toBeUndefined();
          // A missing game is NOT_FOUND, a healthy answer. ERROR means the call
          // failed, and a throttled answer says nothing about the game (#970, #925).
          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
        },
      );
    });

    describe('when it declares fetch games', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_GAMES,
        'describe declares a batch limit of at least one',
        async () => {
          const response = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-fetch-games-limit' }));

          expect(response.fetchGamesMaxIds).toBeGreaterThanOrEqual(1);
        },
      );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_GAMES,
        'fetchGames answers each distinct id once, a known one with its game and an unknown one as not found',
        async () => {
          const { fetchGamesMaxIds = 0 } = await firstValueFrom(
            ctx.driver.describe({ correlationId: 'contract-fetch-games' }),
          );
          const fetchGames = (externalIds: string[]) =>
            lastValueFrom(
              ctx.driver.fetchGames({ correlationId: 'contract-fetch-games', externalIds }).pipe(toArray()),
            );

          // A batch limit of one is valid, and a call naming two distinct IDs
          // would be refused, so such a driver is asked for each on its own.
          // The known ID still repeats, so each call tests deduplication (#925).
          const answers =
            fetchGamesMaxIds >= 2
              ? await fetchGames([ctx.knownExternalId, ctx.unknownExternalId, ctx.knownExternalId])
              : [
                  ...(await fetchGames([ctx.knownExternalId, ctx.knownExternalId])),
                  ...(await fetchGames([ctx.unknownExternalId])),
                ];

          expect(answers).toHaveLength(2);
          const known = answers.find((answer) => answer.externalId === ctx.knownExternalId);
          const unknown = answers.find((answer) => answer.externalId === ctx.unknownExternalId);
          expect(known?.game?.externalId).toBe(ctx.knownExternalId);
          expect(unknown).toBeDefined();
          expect(unknown?.game).toBeUndefined();
          expect(unknown?.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
        },
      );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_GAMES,
        'fetchGames with no ids completes with none',
        async () => {
          const answers = await lastValueFrom(
            ctx.driver.fetchGames({ correlationId: 'contract-fetch-games-none', externalIds: [] }).pipe(toArray()),
          );

          expect(answers).toEqual([]);
        },
      );

      // Truncating would leave ids unanswered with nothing to say so (#925).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_GAMES,
        'fetchGames refuses more distinct ids than its batch limit with INVALID_ARGUMENT',
        async () => {
          const { fetchGamesMaxIds = 0 } = await firstValueFrom(
            ctx.driver.describe({ correlationId: 'contract-fetch-games-over' }),
          );
          const externalIds = Array.from({ length: fetchGamesMaxIds + 1 }, (_, index) => `contract-${index}`);

          const error = await lastValueFrom(
            ctx.driver.fetchGames({ correlationId: 'contract-fetch-games-over', externalIds }).pipe(toArray()),
          ).catch((err: unknown) => err);

          expect(error).toMatchObject({ code: 3 });
        },
      );
    });

    describe('when it declares find upstream account', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
        'findUpstreamAccount finds a known username, with its external id',
        async () => {
          expect(ctx.knownUsername).toBeDefined();

          const response = await firstValueFrom(
            ctx.driver.findUpstreamAccount({ correlationId: 'contract-find-account', username: ctx.knownUsername }),
          );

          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
          expect(response.account?.externalId.trim()).toBeTruthy();
        },
      );

      // A username nobody has is an answer about the upstream account, not a
      // failure: an errored stream would count toward auto-disable (#1226).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
        'findUpstreamAccount answers an unknown username NOT_FOUND, never an errored stream',
        async () => {
          expect(ctx.unknownUsername).toBeDefined();

          const response = await firstValueFrom(
            ctx.driver.findUpstreamAccount({ correlationId: 'contract-find-miss', username: ctx.unknownUsername }),
          );

          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
          expect(response.account).toBeUndefined();
        },
      );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
        'findUpstreamAccount refuses a request naming neither a username nor an external id with INVALID_ARGUMENT',
        async () => {
          const error = await firstValueFrom(
            ctx.driver.findUpstreamAccount({ correlationId: 'contract-find-no-key' }),
          ).catch((err: unknown) => err);

          expect(error).toMatchObject({ code: 3 });
        },
      );
    });

    describe('when it declares fetch expansions', () => {
      // The coordinator caches an expansion list, and tells the client the
      // source is finished, only on SOURCE_DONE. A list that fails ends with
      // ERROR (#536), and a throttled one is a lone RATE_LIMITED frame (#1778).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
        'fetchExpansions terminates with SOURCE_DONE or ERROR, or answers a lone RATE_LIMITED frame',
        async () => {
          const frames = await lastValueFrom(
            ctx.driver
              .fetchExpansions({ correlationId: 'contract-expansions', baseExternalId: ctx.knownExternalId })
              .pipe(toArray()),
          );
          const statuses = frames.map((frame) => frame.status);

          if (statuses.length === 1 && statuses[0] === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED) {
            return;
          }

          expect([proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, proto.ResultStatus.RESULT_STATUS_ERROR]).toContain(
            statuses[statuses.length - 1],
          );
        },
      );
    });

    describe('when it declares fetch family games', () => {
      // The coordinator caches a page, and tells the client the source is
      // finished, only on SOURCE_DONE, as it does for expansions (#1450).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
        'fetchFamilyGames terminates with SOURCE_DONE or ERROR, or answers a lone RATE_LIMITED frame',
        async () => {
          expect(ctx.knownFamilyExternalId).toBeDefined();

          const frames = await lastValueFrom(
            ctx.driver
              .fetchFamilyGames({
                correlationId: 'contract-family-games',
                familyExternalId: ctx.knownFamilyExternalId ?? '',
                limit: 20,
                offset: 0,
              })
              .pipe(toArray()),
          );
          const statuses = frames.map((frame) => frame.status);

          if (statuses.length === 1 && statuses[0] === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED) {
            return;
          }

          expect([proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, proto.ResultStatus.RESULT_STATUS_ERROR]).toContain(
            statuses[statuses.length - 1],
          );
        },
      );

      // A page of at most `limit` games, and a total no smaller than what the
      // page and its offset already show (#1450). The page may hold fewer
      // games than asked for, which is why the case never asks for more.
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
        'fetchFamilyGames sends at most limit RESULT frames and a total that covers them',
        async () => {
          expect(ctx.knownFamilyExternalId).toBeDefined();

          const limit = 2;
          const offset = 1;
          const frames = await lastValueFrom(
            ctx.driver
              .fetchFamilyGames({
                correlationId: 'contract-family-games-page',
                familyExternalId: ctx.knownFamilyExternalId ?? '',
                limit,
                offset,
              })
              .pipe(toArray()),
          );
          const results = frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT);
          const last = frames[frames.length - 1];

          expect(results.length).toBeLessThanOrEqual(limit);

          if (last?.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE && last.total !== undefined) {
            expect(last.total).toBeGreaterThanOrEqual(0);

            if (results.length > 0) {
              expect(last.total).toBeGreaterThanOrEqual(offset + results.length);
            }
          }
        },
      );

      // An offset past the end isn't an error: it sends no games and a total
      // that may be smaller than the offset (#1450).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
        'fetchFamilyGames answers an offset past the end with no RESULT frames',
        async () => {
          expect(ctx.knownFamilyExternalId).toBeDefined();

          const frames = await lastValueFrom(
            ctx.driver
              .fetchFamilyGames({
                correlationId: 'contract-family-games-past-end',
                familyExternalId: ctx.knownFamilyExternalId ?? '',
                limit: 20,
                offset: 100_000,
              })
              .pipe(toArray()),
          );
          const last = frames[frames.length - 1];

          if (last?.status === proto.ResultStatus.RESULT_STATUS_SOURCE_DONE) {
            expect(frames.filter((frame) => frame.status === proto.ResultStatus.RESULT_STATUS_RESULT)).toEqual([]);
            expect(last.total ?? 0).toBeGreaterThanOrEqual(0);
          }
        },
      );
    });

    for (const { operation, name, list } of [searchProductList, gameProductList]) {
      describe(`the products ${name} sends`, () => {
        itWhenDeclared(operation, `${name} sends products with an external id, a title and a kind`, async () => {
          for (const product of productsOf(await list(ctx, {}))) {
            expectWellFormedProduct(product);
          }
        });

        itWhenDeclared(operation, `${name} sends at most limit products`, async () => {
          expect(productsOf(await list(ctx, { limit: 1 })).length).toBeLessThanOrEqual(1);
        });

        // Every kind is asked for, so a driver that ignores the filter fails
        // whatever its products are (#1572).
        itWhenDeclared(operation, `${name} sends only the product kinds asked for`, async () => {
          for (const kind of PRODUCT_KINDS) {
            for (const product of productsOf(await list(ctx, { productKinds: [kind] }))) {
              expect(product?.kind).toBe(kind);
            }
          }
        });

        // A page may be cut before the kinds narrow it, but then it must say
        // so: a short or empty page is otherwise the whole answer (#1572).
        itWhenDeclared(
          operation,
          `${name} sends a product of an asked kind it has, or says it narrowed after paging`,
          async () => {
            const unfiltered = await list(ctx, {});

            expect(unfiltered.some((frame) => frame.filteredAfterPaging === true)).toBe(false);

            for (const kind of new Set(productsOf(unfiltered).map((product) => product?.kind))) {
              expect(kind).toBeDefined();

              const frames = await list(ctx, { productKinds: kind === undefined ? [] : [kind], limit: 1 });
              const statuses = frames.map((frame) => frame.status);

              // A throttled or failed answer says nothing about the kinds.
              if (
                statuses.includes(proto.ResultStatus.RESULT_STATUS_RATE_LIMITED) ||
                statuses.includes(proto.ResultStatus.RESULT_STATUS_ERROR) ||
                statuses[statuses.length - 1] !== proto.ResultStatus.RESULT_STATUS_SOURCE_DONE
              ) {
                continue;
              }

              const narrowedAfterPaging = frames.some((frame) => frame.filteredAfterPaging ?? false);

              expect(productsOf(frames).length > 0 || narrowedAfterPaging).toBe(true);
            }
          },
        );

        itWhenDeclared(operation, `${name} answers an offset past the end with no products and no error`, async () => {
          const frames = await list(ctx, { offset: 100_000 });
          const statuses = frames.map((frame) => frame.status);

          // A game's throttled products are a lone frame; a search still ends with SOURCE_DONE.
          if (
            operation === proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME &&
            statuses.length === 1 &&
            statuses[0] === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED
          ) {
            return;
          }

          expect(productsOf(frames)).toEqual([]);
          expect(statuses).not.toContain(proto.ResultStatus.RESULT_STATUS_ERROR);
          expect(statuses[statuses.length - 1]).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        });

        // Compared with one wider page, not with the total: a driver may leave
        // out a product it can't use, and its pages then hold fewer (#1572).
        itWhenDeclared(operation, `${name} sends the same products one at a time as in one page`, async () => {
          const limit = 5;
          const whole = await list(ctx, { limit });
          const single: proto.GatewayProductResult[] = [];

          for (let offset = 0; offset < limit; offset++) {
            single.push(...(await list(ctx, { limit: 1, offset })));
          }

          // A throttled or failed page says nothing about the products.
          if (
            [...whole, ...single].some(
              ({ status }) =>
                status === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED ||
                status === proto.ResultStatus.RESULT_STATUS_ERROR,
            )
          ) {
            return;
          }

          expect(productIdsOf(single)).toEqual(productIdsOf(whole));
        });

        // A list sent with a total ends at offset + limit >= total, so a
        // total too small hides the products after it (#1572).
        itWhenDeclared(operation, `${name} sends a total that covers the page`, async () => {
          for (const offset of [0, 1]) {
            const frames = await list(ctx, { limit: 2, offset });
            const sent = productsOf(frames).length;
            const total = totalOf(frames);

            if (total !== undefined && sent > 0) {
              expect(total).toBeGreaterThanOrEqual(offset + sent);
            }
          }
        });

        // A page filtered after it was cut can be empty before the end, and
        // only the total tells that apart from the end (#1572).
        itWhenDeclared(operation, `${name} sends a total when it filtered after paging`, async () => {
          for (const kind of PRODUCT_KINDS) {
            const frames = await list(ctx, { limit: 1, productKinds: [kind] });

            if (frames.some((frame) => frame.filteredAfterPaging)) {
              expect(totalOf(frames)).toBeDefined();
            }
          }
        });

        // Without a total, a page with no products says the list has ended
        // (#1572).
        itWhenDeclared(operation, `${name} sends no products after an empty page without a total`, async () => {
          for (const productKinds of [[], ...PRODUCT_KINDS.map((kind) => [kind])]) {
            let ended = false;

            for (let offset = 0; offset < 5; offset++) {
              const frames = await list(ctx, { limit: 1, offset, productKinds });

              // A throttled or failed page says nothing about the products.
              const unanswered = frames.some(
                ({ status }) =>
                  status === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED ||
                  status === proto.ResultStatus.RESULT_STATUS_ERROR,
              );

              if (unanswered || totalOf(frames) !== undefined) {
                break;
              }

              const sent = productsOf(frames).length;

              if (ended) {
                expect(sent).toBe(0);
              }

              ended ||= sent === 0;
            }
          }
        });

        itWhenDeclared(operation, `${name} filtered on each declared axis ends as it does unfiltered`, async () => {
          const { coverage } = await firstValueFrom(ctx.driver.describe({ correlationId: 'contract-coverage' }));
          const unfiltered = await list(ctx, {});

          for (const axis of ctx.filterableAxes.filter((declared) => PRODUCT_FILTER_AXES.includes(declared))) {
            const frames = await list(ctx, { filter: filterOn(axis, coverage) });

            expect(frames[frames.length - 1]?.status).toBe(unfiltered[unfiltered.length - 1]?.status);
          }
        });

        itWhenDeclared(operation, `${name} ignores the filter fields that don't apply to products`, async () => {
          expect(productIdsOf(await list(ctx, { filter: IGNORED_BY_PRODUCTS }))).toEqual(
            productIdsOf(await list(ctx, {})),
          );
        });

        // A product with no game type matches any list of exclusions (#1572).
        itWhenDeclared(operation, `${name} keeps products with no game type under exclusions`, async () => {
          const unclassified = productsOf(await list(ctx, {}))
            .filter(
              (product) =>
                (product?.gameType ?? proto.GameType.GAME_TYPE_UNSPECIFIED) === proto.GameType.GAME_TYPE_UNSPECIFIED,
            )
            .map((product) => product?.externalId);
          const sent = productIdsOf(await list(ctx, { filter: { ...NO_LISTS, excludedGameTypes: [...GAME_TYPES] } }));

          expect(sent).toEqual(expect.arrayContaining(unclassified));
        });

        // Over gRPC an unset enum or boolean arrives missing (#1572).
        itWhenDeclared(operation, `${name} sends total and filtered_after_paging on SOURCE_DONE alone`, async () => {
          const frames = await list(ctx, { productKinds: [proto.ProductKind.PRODUCT_KIND_BOOK] });

          for (const frame of frames.filter((sent) => sent.status !== proto.ResultStatus.RESULT_STATUS_SOURCE_DONE)) {
            expect(frame.total ?? undefined).toBeUndefined();
            expect(frame.filteredAfterPaging ?? false).toBe(false);
          }
        });

        // The total says where a list ends, so it can't count only what the
        // kinds left (#1572).
        itWhenDeclared(operation, `${name} counts total before the product kinds`, async () => {
          const total = totalOf(await list(ctx, {}));

          if (total === undefined) {
            return;
          }

          for (const kind of PRODUCT_KINDS) {
            const narrowed = totalOf(await list(ctx, { productKinds: [kind] }));

            expect(narrowed ?? total).toBe(total);
          }
        });

        itWhenDeclared(operation, `${name} names each game once in a product's links, with a role`, async () => {
          expectWellFormedGameLinks(productsOf(await list(ctx, {})));
        });
      });
    }

    describe('when it declares product search', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
        'searchProducts streams at least one RESULT frame and terminates with SOURCE_DONE',
        async () => {
          const frames = await searchProductList.list(ctx, {});

          expect(productsOf(frames).length).toBeGreaterThanOrEqual(1);
          expect(frames[frames.length - 1]?.status).toBe(proto.ResultStatus.RESULT_STATUS_SOURCE_DONE);
        },
      );
    });

    describe("when it declares a game's products", () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
        'fetchProductsForGame terminates with SOURCE_DONE or ERROR, or answers a lone RATE_LIMITED frame',
        async () => {
          const statuses = (await gameProductList.list(ctx, {})).map((frame) => frame.status);

          if (statuses.length === 1 && statuses[0] === proto.ResultStatus.RESULT_STATUS_RATE_LIMITED) {
            return;
          }

          expect([proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, proto.ResultStatus.RESULT_STATUS_ERROR]).toContain(
            statuses[statuses.length - 1],
          );
        },
      );
    });

    describe('when it declares fetch product', () => {
      const fetchProduct = (externalId: string | undefined) =>
        firstValueFrom(
          ctx.driver.fetchProduct({ correlationId: 'contract-fetch-product', externalId: externalId ?? '' }),
        );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_PRODUCT,
        'fetchProduct answers a known id with that product',
        async () => {
          expect(ctx.knownProductExternalId).toBeDefined();

          const response = await fetchProduct(ctx.knownProductExternalId);

          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_RESULT);
          expect(response.product?.externalId).toBe(ctx.knownProductExternalId);
          expectWellFormedProduct(response.product);
          expectWellFormedGameLinks([response.product]);
        },
      );

      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_PRODUCT,
        'fetchProduct answers an unknown id NOT_FOUND with no product',
        async () => {
          expect(ctx.unknownProductExternalId).toBeDefined();

          const response = await fetchProduct(ctx.unknownProductExternalId);

          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
          expect(response.product).toBeUndefined();
        },
      );

      // A version is never answered as if it were a product (#1572).
      itWhenDeclared(
        proto.Capability.CAPABILITY_FETCH_PRODUCT,
        "fetchProduct answers a version's id NOT_FOUND",
        async () => {
          if (ctx.knownProductVersionExternalId === undefined) {
            return;
          }

          const response = await fetchProduct(ctx.knownProductVersionExternalId);

          expect(response.status).toBe(proto.ResultStatus.RESULT_STATUS_NOT_FOUND);
          expect(response.product).toBeUndefined();
        },
      );
    });

    describe('when it declares list languages', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_LIST_LANGUAGES,
        'listLanguages resolves with an entry array',
        async () => {
          const response = await firstValueFrom(ctx.driver.listLanguages({ correlationId: 'contract-langs' }));

          expect(Array.isArray(response.languages)).toBe(true);
        },
      );
    });

    describe('when it declares list platforms', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_LIST_PLATFORMS,
        'listPlatforms resolves with a platform array',
        async () => {
          const response = await firstValueFrom(ctx.driver.listPlatforms({ correlationId: 'contract-platforms' }));

          expect(Array.isArray(response.platforms)).toBe(true);
        },
      );
    });

    describe('when it declares list categories', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_LIST_CATEGORIES,
        'listCategories resolves with a category array',
        async () => {
          const response = await firstValueFrom(ctx.driver.listCategories({ correlationId: 'contract-categories' }));

          expect(Array.isArray(response.categories)).toBe(true);
        },
      );
    });

    describe('when it declares list mechanics', () => {
      itWhenDeclared(
        proto.Capability.CAPABILITY_LIST_MECHANICS,
        'listMechanics resolves with a mechanic array',
        async () => {
          const response = await firstValueFrom(ctx.driver.listMechanics({ correlationId: 'contract-mechanics' }));

          expect(Array.isArray(response.mechanics)).toBe(true);
        },
      );
    });

    it('dispose is safe to call twice', async () => {
      await ctx.driver.dispose();

      await expect(Promise.resolve(ctx.driver.dispose())).resolves.not.toThrow();
    });
  });
}
