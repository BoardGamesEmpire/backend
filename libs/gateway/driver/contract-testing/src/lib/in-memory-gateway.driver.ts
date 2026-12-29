import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import {
  fetchEachGame,
  invalidUpstreamAccountKey,
  upstreamAccountKeyOf,
} from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import type { Observable } from 'rxjs';
import { concat, from, of, throwError } from 'rxjs';
import { OPERATIONS } from './operations.js';

export interface InMemoryGatewayFixtures {
  /**
   * The operations describe declares, unless set every one the contract suite
   * has cases for. An operation left out answers UNIMPLEMENTED, as a
   * DataGateway may.
   */
  capabilities?: proto.Capability[];

  /** listCategories returns these. */
  categories?: proto.CategoryData[];

  /** The coverage describe declares, none unless set. */
  coverage?: proto.Coverage;

  /**
   * fetchExpansions streams these (as RESULT frames) per base externalId,
   * then SOURCE_DONE, which alone answers a base externalId with none (#1778).
   */
  expansionsByBaseExternalId?: Record<string, proto.GameSearchData[]>;

  /**
   * fetchFamilyGames lists these per family external ID: the page asked for
   * as RESULT frames, then SOURCE_DONE with `total` set to the number of games
   * in the family. A family it has no list for answers SOURCE_DONE with a
   * `total` of 0 (#1450).
   */
  families?: Record<string, proto.GameSearchData[]>;

  /**
   * The most distinct external IDs fetchGames takes, 50 unless set. describe
   * declares it while it declares FetchGames (#925).
   */
  fetchGamesMaxIds?: number;

  /**
   * The search filters describe declares its search narrows by, none unless
   * set. searchGames narrows by a request's filter on these alone.
   */
  filterableAxes?: proto.SearchFilterAxis[];

  /**
   * When set, the product lists cut their page before narrowing it by
   * `product_kinds` and say so with `filtered_after_paging`, as a DataGateway
   * whose upstream can't filter by kind does (#1572).
   */
  filterKindsAfterPaging?: boolean;

  /** fetchGame resolves against these by `externalId`. */
  games?: proto.GameData[];

  /** Reported as gateway_name on ping. */
  gatewayName?: string;

  /** listLanguages returns these. */
  languages?: proto.GatewayLanguageEntry[];

  /** listMechanics returns these. */
  mechanics?: proto.MechanicData[];

  /** listPlatforms returns these. */
  platforms?: proto.PlatformData[];

  /** fetchProduct resolves against these by `externalId`, never by a version's. */
  products?: proto.ProductData[];

  /**
   * fetchProductsForGame lists these per game external ID, narrowed and paged
   * as productSearchResults are. A game it has no list for answers SOURCE_DONE
   * with a `total` of 0 (#1572).
   */
  productsByGameExternalId?: Record<string, proto.ProductSearchData[]>;

  /**
   * searchProducts streams the page asked for of these for ANY query, narrowed
   * by its filter on the axes this driver declares and by its product kinds,
   * then SOURCE_DONE with `total`, counted before the kinds (#1572).
   */
  productSearchResults?: proto.ProductSearchData[];

  /**
   * searchGames streams these (as RESULT frames) for ANY query, then
   * SOURCE_DONE, leaving out those its filter excludes on an axis it
   * declares.
   */
  searchResults?: proto.GameSearchData[];

  /**
   * External IDs fetchGame, fetchGames and fetchProduct answer throttled, each
   * with the milliseconds to wait: RATE_LIMITED and nothing else (#925).
   */
  throttledExternalIds?: Record<string, number>;

  /**
   * When set, searchGames, fetchExpansions, fetchFamilyGames, searchProducts
   * and fetchProductsForGame answer throttled, with this many milliseconds to
   * wait: one RATE_LIMITED frame instead of results. A search still ends with
   * SOURCE_DONE, and an expansion list, a family's page or a game's products
   * are that frame alone (#925).
   */
  throttledStreamRetryAfterMs?: number;

  /**
   * Usernames and external IDs findUpstreamAccount answers throttled, each
   * with the milliseconds to wait: RATE_LIMITED and no account (#1226).
   */
  throttledUpstreamAccountKeys?: Record<string, number>;

  /** The upstream describe declares, none unless set (#925). */
  upstream?: proto.Upstream;

  /**
   * findUpstreamAccount finds these by username, exactly as keyed, and by
   * each one's external ID (#1226).
   */
  upstreamAccountsByUsername?: Record<string, proto.UpstreamAccountData>;
}

/** gRPC's status code for an operation a DataGateway doesn't implement. */
const UNIMPLEMENTED = 12;

/** The batch limit an in-memory driver declares unless its fixtures set one. */
const DEFAULT_FETCH_GAMES_MAX_IDS = 50;

/** The fixture listed for an external ID. An own key only: `constructor` names no fixture (#1450). */
const fixtureFor = <T>(fixtures: Record<string, T> | undefined, externalId: string): T | undefined =>
  fixtures && Object.hasOwn(fixtures, externalId) ? fixtures[externalId] : undefined;

/** Whether a game type passes both of the filter's game type lists (#1570). */
const gameTypeMatches = (filter: proto.SearchFilter | undefined, gameType: proto.GameType): boolean =>
  listMatches(filter?.gameTypes, [gameType], proto.GameType.GAME_TYPE_UNSPECIFIED) &&
  (gameType === proto.GameType.GAME_TYPE_UNSPECIFIED || !filter?.excludedGameTypes.includes(gameType));

/**
 * Whether a list in a search's filter lets a game through: it names nothing,
 * or it names one of the game's values. A game's unspecified value matches
 * no list, even one that names it.
 */
const listMatches = <T>(named: readonly T[] | undefined, values: readonly T[], unspecified: T): boolean =>
  !named?.length || values.some((value) => value !== unspecified && named.includes(value));

/**
 * Whether a year falls in a range, both bounds inclusive. A range with no
 * bound narrows nothing, and an unknown year matches only when the range
 * includes unknown ones (#719).
 */
const yearMatches = (range: proto.IntRange | undefined, year: number | undefined): boolean => {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;

  if (min === undefined && max === undefined) {
    return true;
  }

  return year === undefined
    ? range?.includeUnknown === true
    : (min === undefined || year >= min) && (max === undefined || year <= max);
};

/**
 * Whether a game supports every player count in a range (#869). A bound alone
 * is one count: a minimum of 5 means "supports 5", not "5 or more". A range
 * with no bound narrows nothing, and a game missing either of its counts
 * matches only when the range includes unknown ones.
 */
const playerCountMatches = (
  range: proto.IntRange | undefined,
  minPlayers: number | undefined,
  maxPlayers: number | undefined,
): boolean => {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;
  const gameMin = minPlayers ?? undefined;
  const gameMax = maxPlayers ?? undefined;

  if (min === undefined && max === undefined) {
    return true;
  }

  if (gameMin === undefined || gameMax === undefined) {
    return range?.includeUnknown === true;
  }

  const lo = min ?? max;
  const hi = max ?? min;

  return (lo === undefined || gameMin <= lo) && (hi === undefined || hi <= gameMax);
};

/**
 * Whether a game's whole play time, in minutes, fits a range (#869). A game
 * with one play time plays that long, so it stands for both ends, and a bound
 * left out doesn't narrow that side. A range with no bound narrows nothing,
 * and a game with neither time matches only when the range includes unknown
 * ones.
 */
const playTimeMatches = (
  range: proto.IntRange | undefined,
  minPlaytime: number | undefined,
  maxPlaytime: number | undefined,
): boolean => {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;
  const gameMin = minPlaytime ?? maxPlaytime ?? undefined;
  const gameMax = maxPlaytime ?? minPlaytime ?? undefined;

  if (min === undefined && max === undefined) {
    return true;
  }

  if (gameMin === undefined || gameMax === undefined) {
    return range?.includeUnknown === true;
  }

  return (min === undefined || min <= gameMin) && (max === undefined || gameMax <= max);
};

/**
 * Fixture-backed in-process `DataGatewayDriver`.
 *
 * Dual purpose, mirroring the storage contract-testing pattern:
 *  1. Reference implementation the shared contract suite runs against —
 *     it encodes the expected semantics (clean not-found is a response,
 *     streams terminate, dispose is idempotent). An operation it doesn't
 *     declare answers UNIMPLEMENTED, as a DataGateway may.
 *  2. Test double for registry/consumer specs: `failWith()` flips every RPC
 *     into an errored Observable so transport-agnostic failure tracking can
 *     be exercised without gRPC.
 */
export class InMemoryGatewayDriver implements DataGatewayDriver {
  private failure: Error | undefined;
  private disposedFlag = false;

  constructor(private readonly fixtures: InMemoryGatewayFixtures = {}) {}

  /** All subsequent RPCs error with `error` until {@link restore} is called. */
  failWith(error: Error): void {
    this.failure = error;
  }

  /** Clears a previously injected failure. */
  restore(): void {
    this.failure = undefined;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  ping(request: proto.GatewayPingRequest): Observable<proto.GatewayPingResponse> {
    return (
      this.failed() ??
      of<proto.GatewayPingResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        timestampMs: BigInt(Date.now()),
        gatewayName: this.fixtures.gatewayName ?? 'in-memory-gateway',
        gatewayVersion: '0.0.0-test',
      })
    );
  }

  check(): Observable<proto.HealthCheckResponse> {
    return this.failed() ?? of<proto.HealthCheckResponse>({ status: proto.HealthCheckResponse_ServingStatus.SERVING });
  }

  /**
   * Declares its fixtures' capabilities, coverage, filterable axes and
   * upstream, BCP 47 language codes and plain text, and its batch limit
   * while it declares FetchGames.
   */
  describe(request: proto.DescribeRequest): Observable<proto.DescribeResponse> {
    return (
      this.failed<proto.DescribeResponse>() ??
      of<proto.DescribeResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        capabilities: [...this.capabilities],
        coverage: this.fixtures.coverage ?? { platformTypes: [], contentTypes: [], gameTypes: [] },
        filterableAxes: [...this.filterableAxes],
        languageCodeFormats: {
          acceptedRequestFormats: [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47],
          responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
          passthroughSearchLanguage: false,
        },
        contentFormat: proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,
        upstream: this.fixtures.upstream ?? proto.Upstream.UPSTREAM_UNSPECIFIED,
        ...(this.capabilities.includes(proto.Capability.CAPABILITY_FETCH_GAMES) && {
          fetchGamesMaxIds: this.fetchGamesMaxIds,
        }),
      })
    );
  }

  searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    const refused = this.refused<proto.GatewaySearchResult>(proto.Capability.CAPABILITY_SEARCH);
    if (refused) {
      return refused;
    }

    const throttled = this.throttledFrame(request);
    const results = throttled
      ? [throttled]
      : (this.fixtures.searchResults ?? [])
          .filter((game) => this.matchesFilter(game, request.filter))
          .map((game): proto.GatewaySearchResult => ({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RESULT,
            game,
          }));

    return concat(
      from(results),
      of<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      }),
    );
  }

  fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    return this.refused<proto.FetchGameResponse>(proto.Capability.CAPABILITY_FETCH) ?? this.lookUp(request);
  }

  /** Each distinct id one at a time, as a DataGateway whose upstream has no batch call serves it (#925). */
  fetchGames(request: proto.FetchGamesRequest): Observable<proto.FetchGamesResponse> {
    return (
      this.refused<proto.FetchGamesResponse>(proto.Capability.CAPABILITY_FETCH_GAMES) ??
      fetchEachGame(request, (one) => this.lookUp(one), this.fetchGamesMaxIds)
    );
  }

  /** The RATE_LIMITED frame a throttled search or expansion list answers with, when its fixtures throttle them (#925). */
  private throttledFrame(request: { correlationId: string }): proto.GatewaySearchResult | undefined {
    const retryAfterMs = this.fixtures.throttledStreamRetryAfterMs;

    return retryAfterMs === undefined
      ? undefined
      : { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs };
  }

  private throttledProductFrame(request: { correlationId: string }): proto.GatewayProductResult | undefined {
    const retryAfterMs = this.fixtures.throttledStreamRetryAfterMs;

    return retryAfterMs === undefined
      ? undefined
      : {
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs,
          filteredAfterPaging: false,
        };
  }

  /**
   * One page of a product list: the RESULT frames, then SOURCE_DONE. The kinds
   * narrow before the page is cut unless the fixtures say after, and `total`
   * counts the products before them either way (#1572). An unset `limit`
   * cuts nothing off. Over gRPC an unset offset or list of kinds arrives
   * missing.
   */
  private productPage(
    request: proto.SearchProductsRequest | proto.FetchProductsForGameRequest,
    products: readonly proto.ProductSearchData[],
    limit: number | undefined,
  ): Observable<proto.GatewayProductResult> {
    const matching = products.filter((product) => this.productMatchesFilter(product, request.filter));
    const kinds = request.productKinds ?? [];
    const ofAskedKind = (product: proto.ProductSearchData) => !kinds.length || kinds.includes(product.kind);
    const offset = request.offset ?? 0;
    const cut = (list: readonly proto.ProductSearchData[]) =>
      list.slice(offset, limit === undefined ? undefined : offset + limit);
    const afterPaging = this.fixtures.filterKindsAfterPaging === true;
    const page = afterPaging ? cut(matching).filter(ofAskedKind) : cut(matching.filter(ofAskedKind));

    return concat(
      from(
        page.map((product): proto.GatewayProductResult => ({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          product,
          filteredAfterPaging: false,
        })),
      ),
      of<proto.GatewayProductResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: matching.length,
        filteredAfterPaging: afterPaging && kinds.length > 0,
      }),
    );
  }

  /** One game from the fixtures, as fetchGame answers it and fetchGames answers each id. */
  private lookUp(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    const retryAfterMs = fixtureFor(this.fixtures.throttledExternalIds, request.externalId);
    if (retryAfterMs !== undefined) {
      return of<proto.FetchGameResponse>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs,
      });
    }

    const game = this.fixtures.games?.find((candidate) => candidate.externalId === request.externalId);

    // Clean not-found is a RESPONSE, never an errored stream — the contract
    // consumers rely on to keep healthy interactions out of auto-disable.
    if (!game) {
      return of<proto.FetchGameResponse>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        message: `No game found for externalId ${request.externalId}`,
      });
    }

    return of<proto.FetchGameResponse>({
      correlationId: request.correlationId,
      status: proto.ResultStatus.RESULT_STATUS_RESULT,
      game,
    });
  }

  fetchExpansions(request: proto.FetchExpansionsRequest): Observable<proto.GatewaySearchResult> {
    const refused = this.refused<proto.GatewaySearchResult>(proto.Capability.CAPABILITY_FETCH_EXPANSIONS);
    if (refused) {
      return refused;
    }

    const throttled = this.throttledFrame(request);
    if (throttled) {
      return of(throttled);
    }

    const expansions = fixtureFor(this.fixtures.expansionsByBaseExternalId, request.baseExternalId) ?? [];

    // SOURCE_DONE even when there are none: the coordinator caches a list,
    // and tells the client the source is finished, only on it (#1778).
    return concat(
      from(
        expansions.map((game): proto.GatewaySearchResult => ({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game,
        })),
      ),
      of<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      }),
    );
  }

  fetchFamilyGames(request: proto.FetchFamilyGamesRequest): Observable<proto.GatewaySearchResult> {
    const refused = this.refused<proto.GatewaySearchResult>(proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES);
    if (refused) {
      return refused;
    }

    const throttled = this.throttledFrame(request);
    if (throttled) {
      return of(throttled);
    }

    const games = fixtureFor(this.fixtures.families, request.familyExternalId) ?? [];

    return concat(
      from(
        games.slice(request.offset, request.offset + request.limit).map((game): proto.GatewaySearchResult => ({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game,
        })),
      ),
      of<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: games.length,
      }),
    );
  }

  searchProducts(request: proto.SearchProductsRequest): Observable<proto.GatewayProductResult> {
    const refused = this.refused<proto.GatewayProductResult>(proto.Capability.CAPABILITY_SEARCH_PRODUCTS);
    if (refused) {
      return refused;
    }

    const throttled = this.throttledProductFrame(request);
    if (throttled) {
      return from<proto.GatewayProductResult[]>([
        throttled,
        {
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
          filteredAfterPaging: false,
        },
      ]);
    }

    return this.productPage(request, this.fixtures.productSearchResults ?? [], request.limit);
  }

  fetchProductsForGame(request: proto.FetchProductsForGameRequest): Observable<proto.GatewayProductResult> {
    const refused = this.refused<proto.GatewayProductResult>(proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME);
    if (refused) {
      return refused;
    }

    const throttled = this.throttledProductFrame(request);
    if (throttled) {
      return of(throttled);
    }

    const products = fixtureFor(this.fixtures.productsByGameExternalId, request.gameExternalId) ?? [];

    // Over gRPC a limit of 0 arrives missing, and still asks for no products (#1572).
    return this.productPage(request, products, request.limit ?? 0);
  }

  fetchProduct(request: proto.FetchProductRequest): Observable<proto.FetchProductResponse> {
    const refused = this.refused<proto.FetchProductResponse>(proto.Capability.CAPABILITY_FETCH_PRODUCT);
    if (refused) {
      return refused;
    }

    const retryAfterMs = fixtureFor(this.fixtures.throttledExternalIds, request.externalId);
    if (retryAfterMs !== undefined) {
      return of<proto.FetchProductResponse>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs,
      });
    }

    // Products only: a version's external ID finds nothing (#1572).
    const product = this.fixtures.products?.find((candidate) => candidate.externalId === request.externalId);

    return of<proto.FetchProductResponse>(
      product
        ? { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_RESULT, product }
        : { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND },
    );
  }

  listLanguages(request: proto.ListLanguagesRequest): Observable<proto.ListLanguagesResponse> {
    return (
      this.refused<proto.ListLanguagesResponse>(proto.Capability.CAPABILITY_LIST_LANGUAGES) ??
      of<proto.ListLanguagesResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        languages: this.fixtures.languages ?? [],
      })
    );
  }

  listPlatforms(request: proto.ListPlatformsRequest): Observable<proto.ListPlatformsResponse> {
    return (
      this.refused<proto.ListPlatformsResponse>(proto.Capability.CAPABILITY_LIST_PLATFORMS) ??
      of<proto.ListPlatformsResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        platforms: this.fixtures.platforms ?? [],
      })
    );
  }

  listCategories(request: proto.ListCategoriesRequest): Observable<proto.ListCategoriesResponse> {
    return (
      this.refused<proto.ListCategoriesResponse>(proto.Capability.CAPABILITY_LIST_CATEGORIES) ??
      of<proto.ListCategoriesResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        categories: this.fixtures.categories ?? [],
      })
    );
  }

  listMechanics(request: proto.ListMechanicsRequest): Observable<proto.ListMechanicsResponse> {
    return (
      this.refused<proto.ListMechanicsResponse>(proto.Capability.CAPABILITY_LIST_MECHANICS) ??
      of<proto.ListMechanicsResponse>({
        correlationId: request.correlationId ?? 'in-memory',
        mechanics: this.fixtures.mechanics ?? [],
      })
    );
  }

  /**
   * An account from its fixtures, by username or by external ID: NOT_FOUND
   * when none matches, and RATE_LIMITED when its fixtures throttle the key
   * (#1226).
   */
  findUpstreamAccount(request: proto.FindUpstreamAccountRequest): Observable<proto.FindUpstreamAccountResponse> {
    const refused = this.refused<proto.FindUpstreamAccountResponse>(proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT);
    if (refused) {
      return refused;
    }

    const key = upstreamAccountKeyOf(request);
    if (!key) {
      return invalidUpstreamAccountKey();
    }

    const value = 'username' in key ? key.username : key.externalId;
    // A Map, so a key such as `constructor` reads nothing off Object.prototype.
    const retryAfterMs = new Map(Object.entries(this.fixtures.throttledUpstreamAccountKeys ?? {})).get(value);
    if (retryAfterMs !== undefined) {
      return of<proto.FindUpstreamAccountResponse>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
        retryAfterMs,
      });
    }

    const accounts = new Map(Object.entries(this.fixtures.upstreamAccountsByUsername ?? {}));
    const account =
      'username' in key
        ? accounts.get(key.username)
        : [...accounts.values()].find((candidate) => candidate.externalId === key.externalId);

    return of<proto.FindUpstreamAccountResponse>(
      account
        ? { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_RESULT, account }
        : { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND },
    );
  }

  dispose(): void {
    // Idempotent by contract.
    this.disposedFlag = true;
  }

  private get capabilities(): readonly proto.Capability[] {
    return this.fixtures.capabilities ?? OPERATIONS;
  }

  private get fetchGamesMaxIds(): number {
    return this.fixtures.fetchGamesMaxIds ?? DEFAULT_FETCH_GAMES_MAX_IDS;
  }

  private get filterableAxes(): readonly proto.SearchFilterAxis[] {
    return this.fixtures.filterableAxes ?? [];
  }

  /** Whether a game matches a filter, judged on the axes this driver declares alone. */
  private matchesFilter(game: proto.GameSearchData, filter: proto.SearchFilter | undefined): boolean {
    const declares = (axis: proto.SearchFilterAxis): boolean => this.filterableAxes.includes(axis);

    return (
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE) ||
        listMatches(filter?.contentTypes, [game.contentType], proto.ContentType.CONTENT_TYPE_UNSPECIFIED)) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE) || gameTypeMatches(filter, game.gameType)) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE) ||
        listMatches(
          filter?.platformTypes,
          (game.availablePlatforms ?? []).map((platform) => platform.platformType),
          proto.PlatformType.PLATFORM_TYPE_UNSPECIFIED,
        )) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR) ||
        yearMatches(filter?.publishYear, game.yearPublished)) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT) ||
        playerCountMatches(filter?.playerCount, game.minPlayers, game.maxPlayers)) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAY_TIME) ||
        playTimeMatches(filter?.playTime, game.minPlaytime, game.maxPlaytime))
    );
  }

  /**
   * Whether a product matches a filter, judged on the axes this driver
   * declares and that apply to products: platform type, game type and publish
   * year (#1572).
   */
  private productMatchesFilter(product: proto.ProductSearchData, filter: proto.SearchFilter | undefined): boolean {
    const declares = (axis: proto.SearchFilterAxis): boolean => this.filterableAxes.includes(axis);

    return (
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE) || gameTypeMatches(filter, product.gameType)) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE) ||
        listMatches(
          filter?.platformTypes,
          product.platform ? [product.platform.platformType] : [],
          proto.PlatformType.PLATFORM_TYPE_UNSPECIFIED,
        )) &&
      (!declares(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR) ||
        yearMatches(filter?.publishYear, product.yearPublished))
    );
  }

  private failed<T>(): Observable<T> | undefined {
    return this.failure ? throwError(() => this.failure as Error) : undefined;
  }

  /** The injected failure, or UNIMPLEMENTED when `operation` isn't declared. */
  private refused<T>(operation: proto.Capability): Observable<T> | undefined {
    if (this.failure || this.capabilities.includes(operation)) {
      return this.failed<T>();
    }

    return throwError(() =>
      Object.assign(new Error(`${operation} is not declared by this driver`), { code: UNIMPLEMENTED }),
    );
  }
}
