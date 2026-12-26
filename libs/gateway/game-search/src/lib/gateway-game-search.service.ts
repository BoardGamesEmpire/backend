import { convertToMarkdown } from '@bge/content-format';
import type { ContentFormat, SearchFilterAxis } from '@bge/database';
import { DatabaseService, DataGatewayCapability } from '@bge/database';
import type { GatewayResolution, SearchResolution, SearchRoute } from '@bge/gateway-registry';
import { GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { SearchLanguageFormats } from '@bge/language';
import { SearchLanguageService } from '@bge/language';
import { DEFAULT_MAX_OFFSET, FAMILY_GAMES_MAX_LIMIT, GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';
import { upstreamAccountKeyOf } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { defer, EMPTY, forkJoin, from, Observable, of } from 'rxjs';
import { bufferCount, catchError, concatMap, endWith, map, mergeMap, tap } from 'rxjs/operators';
import { hashedKeyPart } from './cache-key';
import type { ResultFilter } from './search-filter';
import { filterFor, matchesFilter, toResultFilter, unfilterableAxes } from './search-filter';

/**
 * Cap for concurrent per-game dedup lookups on the cache-replay path. Live
 * gateway streams serialize through concatMap; replay has the whole result
 * set up front, so it fans out — bounded so a hot query can't monopolize the
 * connection pool. Rows are looked up this many at a time, in the cached
 * order, so a replay sends them in the order the live answer did (#1450).
 */
const DEDUP_CONCURRENCY = 10;

/** Which DataGateway stream a frame belongs to; it names the stream in the logs. */
type GatewayStream = 'Search' | 'Expansions' | 'Families';

/**
 * A game list as the cache holds it: what the DataGateway sent, and for a
 * family's page the family's total when the DataGateway knew it (#1450).
 */
interface CachedGameList {
  games: proto.GameSearchData[];
  total?: number;
}

/**
 * How one list is answered, once its request is in the DataGateway's own
 * terms: from the cache, or by asking the DataGateway.
 */
interface PreparedList {
  live: () => Observable<proto.SearchGameResult>;
  readCache: () => Promise<CachedGameList | undefined>;
}

/**
 * A search whose route was read: the request already built from it, which
 * keyed the cache, and the driver to send it to.
 */
interface RoutedSearch {
  gatewayRequest: proto.GatewaySearchRequest;
  resolve: () => Promise<SearchResolution>;
}

/**
 * Why a family page request's paging can't be sent on, or undefined when it
 * can. gRPC is the coordinator's own trust boundary, and a plugin DataGateway
 * gets whatever paging it's sent, so it's checked here as well as in the API
 * (#1450).
 */
function familyPagingError({ limit, offset }: proto.CoordinatorFetchFamilyGamesRequest): string | undefined {
  if (!Number.isInteger(limit) || limit < 1 || limit > FAMILY_GAMES_MAX_LIMIT) {
    return `limit must be a whole number from 1 to ${FAMILY_GAMES_MAX_LIMIT}, not ${limit}`;
  }

  if (!Number.isInteger(offset) || offset < 0 || offset > DEFAULT_MAX_OFFSET) {
    return `offset must be a whole number from 0 to ${DEFAULT_MAX_OFFSET}, not ${offset}`;
  }

  return undefined;
}

/**
 * A failure as a log line may name it when its message may carry personal
 * data: the error's name, its gRPC code when it has one, and a routing
 * refusal's reason, which are the server's own words (#1226).
 */
function failureKind(err: unknown): string {
  if (!(err instanceof Error)) {
    return typeof err;
  }

  const parts = [err.name];
  if ('code' in err && (typeof err.code === 'number' || typeof err.code === 'string')) {
    parts.push(`code ${err.code}`);
  }

  if (err instanceof GatewayRoutingRefusedError) {
    parts.push(`reason ${err.reason}`);
  }

  return parts.join(', ');
}

/**
 * One live gateway stream's games, cached when the gateway sends SOURCE_DONE.
 * A status frame before that (rate limit, unavailability, error) marks the
 * set partial: replayed for the cache TTL, it would hide the failure behind a
 * short result list.
 */
interface SearchAccumulator {
  games: proto.GameSearchData[];

  /**
   * A family page's offset (#1450). A page past the family's end isn't
   * cached, so a sweep of offsets can't fill the cache with empty pages.
   */
  offset?: number;

  partial: boolean;
}

/**
 * Fan-out game search + fetch across gateway drivers. Extracted from the
 * coordinator app (#193) so any host — coordinator today, the API process in
 * Phase 1 — can serve search over the same registry. Distinct from the
 * API-side `GameSearchService` (`@bge/game-search`), which combines local-DB
 * search with this external fan-out (via the coordinator client today,
 * in-process in Phase 1).
 *
 * Deliberate fixes over the coordinator original (review findings, #193):
 *  - RESULT/SOURCE_DONE ordering: per-gateway frames flow through concatMap
 *    so the synchronous SOURCE_DONE frame can no longer overtake RESULT
 *    frames whose dedup lookups are still in flight.
 *  - fetchExpansions doesn't pre-filter on isConnected — resolve() lazily
 *    connects, and genuine unavailability surfaces as an UNAVAILABLE frame
 *    instead of a silent skip. It asks the one DataGateway it's named, by
 *    the base game's external ID there (#1067).
 *  - Cache-replay dedup concurrency is bounded (DEDUP_CONCURRENCY).
 */
@Injectable()
export class GatewayGameSearchService {
  private readonly logger = new Logger(GatewayGameSearchService.name);
  private readonly searchCachePrefix = 'bge:search';
  private readonly expansionsCachePrefix = 'bge:expansions';
  private readonly familiesCachePrefix = 'bge:families';

  /**
   * TTL for cached search results per DataGateway and request sent to it, for
   * a DataGateway's expansion list of a base game (#1067), and for a page of a
   * family's games (#1450) — 5 minutes
   */
  private readonly searchCacheTTL = 5 * 60 * 1000;

  constructor(
    private readonly db: DatabaseService,
    private readonly registry: GatewayRegistryService,
    private readonly searchLanguages: SearchLanguageService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Searches the requested DataGateways, or, when none is named, every one
   * this process has connected that may search and whose coverage overlaps
   * the request's filter. Streams SearchGameResult frames as they arrive,
   * with deduplication metadata resolved against GameSource for each RESULT
   * frame.
   *
   * A filtered search sends each DataGateway the filter on the axes its
   * search narrows by, and removes every result the filter excludes, however
   * the DataGateway narrowed (#713). A named DataGateway whose coverage
   * doesn't overlap the filter isn't asked, and answers SOURCE_DONE alone.
   * A publish year narrows the results but never skips a DataGateway, since
   * none declares which years it covers (#719). A player count or play time
   * that keeps no unknown values skips a DataGateway that doesn't declare it:
   * without that promise none of its results can be counted on to pass.
   * Unless its coverage misses first, that DataGateway answers UNFILTERABLE
   * alone (#869).
   */
  searchGames(request: proto.SearchGamesRequest): Observable<proto.SearchGameResult> {
    this.logger.debug(
      `Received search request with query '${request.query}' for gateways [${request.gatewayIds?.join(', ')}]`,
    );

    const resultFilter = toResultFilter(request.filter);
    const rawIds = request.gatewayIds ?? [];

    // Each id starts a search, and gRPC is the coordinator's own boundary, so
    // a list longer than the API allows is refused here too, before any
    // DataGateway is asked, and a repeated id is searched once (#1946).
    if (rawIds.length > GAME_SEARCH_MAX_GATEWAY_IDS) {
      const message = `gatewayIds may name at most ${GAME_SEARCH_MAX_GATEWAY_IDS} DataGateways, not ${rawIds.length}`;
      this.logger.warn(`Refused a search request: ${message}`);

      return this.errorGameSearchResult('', request.correlationId, message);
    }

    // Filter blank/invalid ids: a targeted request searches only the valid
    // ids among those given (never resolves '' or a non-string leaked from a
    // hand-built request); an untargeted request (no gatewayIds) goes to every
    // connected DataGateway that may search. Distinguishing on the raw array
    // keeps ['bgg',''] a targeted search of ['bgg'], and [''] an empty
    // targeted search (→ EMPTY) rather than silently widening to "all".
    const targeted = rawIds.length > 0;
    const requestedIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];

    // A named DataGateway that may not search is still asked for, so its
    // refusal comes back as an UNAVAILABLE frame that says why. One this
    // process hasn't connected yet isn't reached by an untargeted search (#722).
    const targetIds$ = targeted
      ? of(requestedIds)
      : defer(() => from(this.registry.routableGatewayIds(DataGatewayCapability.Search, resultFilter)));

    return targetIds$.pipe(
      mergeMap((ids) => from(ids)),
      tap((id) => this.logger.debug(`Initiating search on gateway ${id} for query '${request.query}'`)),
      mergeMap((id) => this.searchGateway(id, request, resultFilter)),
    );
  }

  /**
   * Fetch full GameData for a single game from a specific gateway, for a user
   * waiting on screen, so it goes as live traffic. Imports never come through
   * here: the gateway worker calls the DataGateway itself, as background
   * (#925). Bypasses the search cache.
   *
   * A DataGateway that can't be resolved (unknown, disabled, not connected, or
   * not allowed to fetch) answers UNAVAILABLE, saying why, as the expansions
   * and family lists do. A failure once it's asked answers ERROR (#1450).
   */
  fetchGame(request: proto.CoordinatorFetchGameRequest): Observable<proto.CoordinatorFetchGameResponse> {
    const { gatewayId, correlationId } = request;

    return defer(() => from(this.registry.resolveWithFormats(gatewayId, DataGatewayCapability.Fetch))).pipe(
      concatMap(async ({ driver, languageFormats }) => ({
        driver,
        searchLanguage: await this.searchLanguages.translate(gatewayId, request.searchLanguage, languageFormats),
      })),
      concatMap(({ driver, searchLanguage }) =>
        defer(() => {
          this.logger.debug(`Fetching game from DataGateway ${gatewayId} with externalId ${request.externalId}`);

          return driver.fetchGame({
            correlationId,
            externalId: request.externalId,
            searchLanguage,
            // A user is waiting on screen for this fetch; every import goes
            // through the gateway worker as background instead (#925).
            trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
          });
        }).pipe(
          tap((response) => {
            // Guard the pretty-print: JSON.stringify of a multi-KB game payload
            // would otherwise run on every response even when debug is disabled.
            if (Logger.isLevelEnabled('debug')) {
              this.logger.debug(
                `Received fetchGame response from DataGateway ${gatewayId} with status ${
                  response.status
                } : ${JSON.stringify(response.game, null, 2)}`,
              );
            }
          }),
          map((response: proto.FetchGameResponse) => ({ ...response, gatewayId })),
          catchError((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.error(`FetchGame failed for DataGateway ${gatewayId}: ${message}`);

            return of<proto.CoordinatorFetchGameResponse>({
              correlationId,
              gatewayId,
              status: proto.ResultStatus.RESULT_STATUS_ERROR,
              message,
            });
          }),
        ),
      ),
      // Resolve/lazy-connect failure, or a refusal to route → DataGateway unavailable.
      catchError((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`DataGateway ${gatewayId} unavailable for FetchGame: ${message}`);

        return of<proto.CoordinatorFetchGameResponse>({
          correlationId,
          gatewayId,
          status: proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
          message: this.unavailableMessage(gatewayId, err),
        });
      }),
    );
  }

  /**
   * Asks one DataGateway for a user's upstream account, by the username or
   * external ID the request names, as live traffic: the user is waiting to
   * link it (#1226). A DataGateway that can't be reached, may not serve the
   * lookup, or fails it answers ERROR with the reason, never an errored
   * stream. The key is read as the driver contract reads it; a request naming
   * no key reaches the driver without one, which refuses it. The username is
   * the user's personal data, and a driver's error may quote it, so the log
   * names a failure by the error's name and code, never its message.
   */
  findUpstreamAccount(
    request: proto.CoordinatorFindUpstreamAccountRequest,
  ): Observable<proto.CoordinatorFindUpstreamAccountResponse> {
    const key = upstreamAccountKeyOf(request);

    return defer(() => from(this.registry.resolve(request.gatewayId, DataGatewayCapability.FindUpstreamAccount))).pipe(
      concatMap((driver) =>
        driver.findUpstreamAccount({
          correlationId: request.correlationId,
          ...key,
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
        }),
      ),
      tap((response) =>
        this.logger.debug(
          `Received findUpstreamAccount response from DataGateway ${request.gatewayId} with status ${response.status}`,
        ),
      ),
      map((response): proto.CoordinatorFindUpstreamAccountResponse => ({ ...response, gatewayId: request.gatewayId })),
      catchError((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`FindUpstreamAccount failed for DataGateway ${request.gatewayId}: ${failureKind(err)}`);

        return of<proto.CoordinatorFindUpstreamAccountResponse>({
          correlationId: request.correlationId,
          gatewayId: request.gatewayId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        });
      }),
    );
  }

  /**
   * Asks one DataGateway for a base game's expansions, by the base game's
   * external ID there. A game on this server is asked for by the API, once
   * per DataGateway link, after it checks the actor may read the game: this
   * service has no actor to check that against (#1067).
   */
  fetchExpansions(request: proto.CoordinatorFetchExpansionsRequest): Observable<proto.SearchGameResult> {
    return this.fetchExpansionsFromGateway(
      request.gatewayId,
      request.baseExternalId,
      request.correlationId,
      request.searchLanguage,
    );
  }

  /**
   * Asks one DataGateway for a page of a family's games, by the family's
   * external ID there, or answers from the cache with the page it gave within
   * the last 5 minutes (#1450). The SOURCE_DONE frame carries the family's
   * total when the DataGateway knows it, live and on replay. Paging outside
   * what the API allows answers ERROR without asking the DataGateway.
   */
  fetchFamilyGames(request: proto.CoordinatorFetchFamilyGamesRequest): Observable<proto.SearchGameResult> {
    const { gatewayId, correlationId } = request;

    const pagingError = familyPagingError(request);
    if (pagingError !== undefined) {
      this.logger.warn(`Refused a family page request for DataGateway ${gatewayId}: ${pagingError}`);

      return this.errorGameSearchResult(gatewayId, correlationId, pagingError);
    }

    return this.listFromCacheOrGateway(
      'Families',
      gatewayId,
      correlationId,
      DataGatewayCapability.FetchFamilyGames,
      async ({ driver, contentFormat, languageFormats }) => {
        const gatewayRequest: proto.FetchFamilyGamesRequest = {
          correlationId,
          familyExternalId: request.familyExternalId,
          searchLanguage: await this.searchLanguages.translate(gatewayId, request.searchLanguage, languageFormats),
          limit: request.limit,
          offset: request.offset,
          // A user is waiting on screen for the list (#925).
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
        };
        const cacheKey = this.buildFamiliesCacheKey(gatewayId, gatewayRequest);

        return {
          readCache: () => this.cache.get<CachedGameList>(cacheKey),
          live: () => {
            const accumulator: SearchAccumulator = { games: [], partial: false, offset: gatewayRequest.offset };

            return driver
              .fetchFamilyGames(gatewayRequest)
              .pipe(
                concatMap((result: proto.GatewaySearchResult) =>
                  this.mapGatewayResult('Families', gatewayId, result, accumulator, cacheKey, {}, contentFormat),
                ),
              );
          },
        };
      },
    );
  }

  private searchGateway(
    gatewayId: string,
    request: proto.SearchGamesRequest,
    resultFilter: ResultFilter,
  ): Observable<proto.SearchGameResult> {
    return defer(() => from(this.registry.searchRoute(gatewayId, resultFilter))).pipe(
      // A route that can't be read leaves the search to the live path, as a
      // cache miss does. It reads the row again, and if that fails too it
      // answers UNAVAILABLE, keeping the failure's detail for the log.
      catchError((err) => {
        this.logger.warn(
          `Search route read failed for gateway ${gatewayId}; falling through to live fetch: ${
            err instanceof Error ? err.message : err
          }`,
        );
        return of<SearchRoute>({ routable: false });
      }),
      mergeMap((route) => {
        // One that may not search now gets the live path, never its cache:
        // the gateway registry refuses it, saying why, or connects and
        // interviews one never interviewed, whose coverage it then reads.
        if (!route.routable) {
          return this.fetchFromGateway(gatewayId, request, resultFilter);
        }

        if (!route.covers) {
          return this.uncoveredSearch(gatewayId, request.correlationId);
        }

        // Checked before the cache read: one that can't apply a range the
        // search names isn't asked, nor answered from its cache (#869).
        const unfilterable = unfilterableAxes(resultFilter, route.filterableAxes);
        if (unfilterable.length > 0) {
          return this.unfilterableSearch(gatewayId, request.correlationId, unfilterable);
        }

        return from(this.gatewayRequest(gatewayId, request, route)).pipe(
          mergeMap((gatewayRequest) =>
            from(this.cache.get<proto.GameSearchData[]>(this.buildSearchCacheKey(gatewayId, gatewayRequest))).pipe(
              catchError((err) => {
                this.logger.warn(
                  `Search cache read failed for gateway ${gatewayId}; falling through to live fetch: ${
                    err instanceof Error ? err.message : err
                  }`,
                );
                return of(undefined);
              }),
              mergeMap((cached) => {
                if (cached === undefined) {
                  this.logger.debug(`Cache miss for gateway ${gatewayId} and query '${request.query}'`);
                  // Asked by the route already read, so its row isn't read
                  // again, with the request its cache key was built from.
                  return this.fetchFromGateway(gatewayId, request, resultFilter, {
                    gatewayRequest,
                    resolve: async () => ({
                      driver: await route.driver(),
                      filterableAxes: route.filterableAxes,
                      contentFormat: route.contentFormat,
                      languageFormats: route.languageFormats,
                    }),
                  });
                }

                this.logger.debug(`Cache hit for gateway ${gatewayId} and query '${request.query}'`);
                return this.emitCachedResults(
                  gatewayId,
                  request.correlationId,
                  cached,
                  resultFilter,
                  route.contentFormat,
                );
              }),
            ),
          ),
        );
      }),
      catchError((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Search failed for gateway ${gatewayId}: ${message}`);

        return this.errorGameSearchResult(gatewayId, request.correlationId, message);
      }),
    );
  }

  /**
   * Asks the DataGateway live, resolving it through the gateway registry,
   * which refuses one that may not search, saying why, and interviews one
   * never interviewed. A caller that has read its route passes `routed`
   * instead: that route's driver, and the request it built, so neither the
   * row nor the language links are read twice (#39).
   */
  private fetchFromGateway(
    gatewayId: string,
    request: proto.SearchGamesRequest,
    resultFilter: ResultFilter,
    routed?: RoutedSearch,
  ): Observable<proto.SearchGameResult> {
    const resolve = (): Promise<SearchResolution | null> =>
      routed ? routed.resolve() : this.registry.resolveSearch(gatewayId, resultFilter);

    return defer(resolve).pipe(
      mergeMap((resolved) => {
        if (!resolved) {
          return this.uncoveredSearch(gatewayId, request.correlationId);
        }

        // Checked here too for the live path: a named DataGateway this process
        // hasn't connected arrives without a route, and its search filters
        // are read only as it's resolved (#869).
        const unfilterable = unfilterableAxes(resultFilter, resolved.filterableAxes);
        if (unfilterable.length > 0) {
          return this.unfilterableSearch(gatewayId, request.correlationId, unfilterable);
        }

        const gatewayRequest$ = routed
          ? of(routed.gatewayRequest)
          : from(this.gatewayRequest(gatewayId, request, resolved));

        return gatewayRequest$.pipe(
          mergeMap((gatewayRequest) => this.searchLive(gatewayId, gatewayRequest, resultFilter, resolved)),
        );
      }),
      // Resolve/lazy-connect failure, or a refusal to route the search → the
      // DataGateway is unavailable, distinct from a mid-stream gRPC error
      // (handled above as ERROR).
      catchError((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Gateway ${gatewayId} unavailable: ${message}`);

        return this.errorGameSearchResult(
          gatewayId,
          request.correlationId,
          this.unavailableMessage(gatewayId, err),
          proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
        );
      }),
    );
  }

  /**
   * Sends the DataGateway the search and maps its stream. A stream that
   * errors partway ends with an ERROR frame.
   */
  private searchLive(
    gatewayId: string,
    gatewayRequest: proto.GatewaySearchRequest,
    resultFilter: ResultFilter,
    { contentFormat, driver }: SearchResolution,
  ): Observable<proto.SearchGameResult> {
    const cacheKey = this.buildSearchCacheKey(gatewayId, gatewayRequest);
    const accumulator: SearchAccumulator = { games: [], partial: false };

    return driver.searchGames(gatewayRequest).pipe(
      // concatMap, not mergeMap: RESULT frames resolve dedup against the
      // DB while SOURCE_DONE maps synchronously — merged, the completion
      // frame overtakes still-pending RESULTs and consumers finalize the
      // source early. Serializing preserves gateway emission order (and
      // caps dedup concurrency on the live path as a side effect).
      concatMap((result: proto.GatewaySearchResult) =>
        this.mapGatewayResult('Search', gatewayId, result, accumulator, cacheKey, resultFilter, contentFormat),
      ),
      catchError((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`gRPC stream error from gateway ${gatewayId}: ${message}`);

        return this.errorGameSearchResult(gatewayId, gatewayRequest.correlationId, message);
      }),
    );
  }

  /**
   * One frame of a DataGateway's live stream, for a search or an expansion
   * list (#1067) alike: its game accumulated for the cache and sent if the
   * filter matches, a status frame relayed and marking the list partial, and
   * the list cached on SOURCE_DONE. `what` names the stream in the logs, and
   * a family's page (#1450) also carries the DataGateway's total on its
   * SOURCE_DONE frame and in the cache.
   */
  private mapGatewayResult(
    what: GatewayStream,
    gatewayId: string,
    result: proto.GatewaySearchResult,
    accumulator: SearchAccumulator,
    cacheKey: string,
    resultFilter: ResultFilter,
    contentFormat: ContentFormat | null,
  ): Observable<proto.SearchGameResult> {
    this.logger.debug(`Received search result from gateway ${gatewayId} with status ${result.status}`);
    const base = { correlationId: result.correlationId, gatewayId };

    if (
      result.status !== proto.ResultStatus.RESULT_STATUS_RESULT &&
      result.status !== proto.ResultStatus.RESULT_STATUS_SOURCE_DONE
    ) {
      accumulator.partial = true;
    }

    switch (result.status) {
      case proto.ResultStatus.RESULT_STATUS_RESULT: {
        if (!result.game) {
          this.logger.warn(`Received RESULT status from gateway ${gatewayId} without game data`);

          return EMPTY;
        }

        // The cache holds whatever the DataGateway answered, its summaries
        // unconverted, so the filter applies again on replay, and two
        // searches it would have answered alike share the entry.
        this.logger.debug(`Accumulating game with externalId ${result.game.externalId} from gateway ${gatewayId}`);
        accumulator.games.push(result.game);

        if (!matchesFilter(result.game, resultFilter)) {
          return EMPTY;
        }

        // Async dedup check
        return this.toResultFrame(gatewayId, result.correlationId, result.game, contentFormat);
      }

      case proto.ResultStatus.RESULT_STATUS_SOURCE_DONE: {
        this.logger.debug(`Gateway ${gatewayId} has completed sending results`);

        // Only a family's page has a total; tested against undefined, since
        // a total of 0 is an answer (#1450).
        const total = what === 'Families' ? result.total : undefined;

        // Persist accumulated results to cache once the gateway signals
        // completion, unless it reported a problem first
        this.cacheUnlessPartial(what, gatewayId, cacheKey, accumulator, total);
        return of<proto.SearchGameResult>({
          ...base,
          status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
          ...(total !== undefined && { total }),
        });
      }

      case proto.ResultStatus.RESULT_STATUS_RATE_LIMITED: {
        this.logger.warn(
          `Gateway ${gatewayId} is rate limited: ${result.message ?? 'No additional info'}, retry after ${
            result.retryAfterMs ?? 'unknown'
          } ms`,
        );

        return of<proto.SearchGameResult>({
          ...base,
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          message: result.message,
          retryAfterMs: result.retryAfterMs,
        });
      }

      case proto.ResultStatus.RESULT_STATUS_UNAVAILABLE: {
        this.logger.warn(`Gateway ${gatewayId} is unavailable: ${result.message ?? 'No additional info'}`);

        return of<proto.SearchGameResult>({
          ...base,
          status: proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
          message: result.message,
        });
      }

      case proto.ResultStatus.RESULT_STATUS_ERROR: {
        this.logger.error(`Received error status from gateway ${gatewayId}: ${result.message ?? 'Unknown error'}`);
        return this.errorGameSearchResult(gatewayId, result.correlationId, result.message ?? 'Unknown error');
      }

      default: {
        this.logger.warn(`Received unknown status ${result.status} from gateway ${gatewayId}`);
        return this.errorGameSearchResult(gatewayId, result.correlationId, `Unknown status ${result.status}`);
      }
    }
  }

  /**
   * Emit the cached GameSearchData frames the filter matches, in the cached
   * order, followed by SOURCE_DONE, running dedup fresh for each (cache
   * doesn't store inSystem — it changes over time).
   */
  private emitCachedResults(
    gatewayId: string,
    correlationId: string,
    cached: proto.GameSearchData[],
    resultFilter: ResultFilter,
    contentFormat: ContentFormat | null,
    total?: number,
  ): Observable<proto.SearchGameResult> {
    const matching = cached.filter((game) => matchesFilter(game, resultFilter));

    const resultFrames$ = from(matching).pipe(
      // Bounded: an unbounded fan-out here issues one findUnique per cached
      // game simultaneously and can saturate the Prisma pool on hot queries.
      // A batch at a time, each sent in the cached order, so a client paging
      // a list doesn't see its rows shuffle on replay (#1450). endWith keeps
      // SOURCE_DONE last regardless (appended on completion).
      bufferCount(DEDUP_CONCURRENCY),
      concatMap((batch) =>
        forkJoin(batch.map((game) => this.toResultFrame(gatewayId, correlationId, game, contentFormat))),
      ),
      concatMap((frames) => from(frames)),
    );

    return resultFrames$.pipe(
      endWith<proto.SearchGameResult>({
        correlationId,
        gatewayId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        ...(total !== undefined && { total }),
      }),
      tap(() =>
        this.logger.debug(`Emitted ${matching.length} of ${cached.length} cached results for DataGateway ${gatewayId}`),
      ),
    );
  }

  /**
   * Asks the DataGateway for a base game's expansions, or answers from the
   * cache with the list it gave within the last 5 minutes (#1067). Which rows
   * are already in the catalog is looked up fresh either way.
   */
  private fetchExpansionsFromGateway(
    gatewayId: string,
    baseExternalId: string,
    correlationId: string,
    searchLanguage?: string,
  ): Observable<proto.SearchGameResult> {
    return this.listFromCacheOrGateway(
      'Expansions',
      gatewayId,
      correlationId,
      DataGatewayCapability.FetchExpansions,
      async ({ driver, contentFormat, languageFormats }) => {
        const gatewayRequest: proto.FetchExpansionsRequest = {
          correlationId,
          baseExternalId,
          searchLanguage: await this.searchLanguages.translate(gatewayId, searchLanguage, languageFormats),
          // A user is waiting on screen for the list (#925).
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
        };
        const cacheKey = this.buildExpansionsCacheKey(gatewayId, gatewayRequest);

        return {
          readCache: async () => {
            const games = await this.cache.get<proto.GameSearchData[]>(cacheKey);

            return games === undefined ? undefined : { games };
          },
          live: () => {
            const accumulator: SearchAccumulator = { games: [], partial: false };

            return driver.fetchExpansions(gatewayRequest).pipe(
              // Same ordering rationale as searchLive: async RESULT frames
              // must not be overtaken by synchronously-mapped status frames.
              concatMap((result: proto.GatewaySearchResult) =>
                this.mapGatewayResult('Expansions', gatewayId, result, accumulator, cacheKey, {}, contentFormat),
              ),
            );
          },
        };
      },
    );
  }

  /**
   * A game list one DataGateway is asked for by a single key, an expansion
   * list (#1067) or a family's page (#1450): answered from the cache when it
   * holds the list, or by asking the DataGateway live. It's resolved before
   * the cache is read, so one disabled, or no longer allowed to serve
   * `capability`, since its list was cached answers UNAVAILABLE, never the
   * cached rows. `prepare` then builds the request in the DataGateway's own
   * terms, its language translated, which the cache key follows (#39). A list
   * has no search filter, so every cached row is sent.
   */
  private listFromCacheOrGateway(
    what: GatewayStream,
    gatewayId: string,
    correlationId: string,
    capability: DataGatewayCapability,
    prepare: (resolution: GatewayResolution) => Promise<PreparedList>,
  ): Observable<proto.SearchGameResult> {
    return defer(() => from(this.registry.resolveWithFormats(gatewayId, capability))).pipe(
      mergeMap((resolution) =>
        defer(() => prepare(resolution)).pipe(
          mergeMap(({ live, readCache }) =>
            defer(readCache).pipe(
              catchError((err) => {
                this.logger.warn(
                  `${what} cache read failed for DataGateway ${gatewayId}; falling through to live fetch: ${
                    err instanceof Error ? err.message : err
                  }`,
                );
                return of(undefined);
              }),
              mergeMap((cached) =>
                cached === undefined
                  ? live()
                  : this.emitCachedResults(
                      gatewayId,
                      correlationId,
                      cached.games,
                      {},
                      resolution.contentFormat,
                      cached.total,
                    ),
              ),
            ),
          ),
          catchError((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.error(`${what} stream failed for DataGateway ${gatewayId}: ${message}`);

            return this.errorGameSearchResult(gatewayId, correlationId, message);
          }),
        ),
      ),
      // Resolve/lazy-connect failure, or a refusal to route → DataGateway unavailable.
      catchError((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`DataGateway ${gatewayId} unavailable: ${message}`);

        return this.errorGameSearchResult(
          gatewayId,
          correlationId,
          this.unavailableMessage(gatewayId, err),
          proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
        );
      }),
    );
  }

  /**
   * Writes one live stream's games to the cache, unless the DataGateway
   * reported a problem before it was done. A family's page is cached with its
   * total, and not at all when it's past the family's end: at or past the
   * total, or empty when the DataGateway sent none. The first page never is,
   * so an empty family is cached too (#1450). A failed write is only logged.
   */
  private cacheUnlessPartial(
    what: GatewayStream,
    gatewayId: string,
    cacheKey: string,
    accumulator: SearchAccumulator,
    total?: number,
  ): void {
    if (accumulator.partial) {
      return;
    }

    let value: proto.GameSearchData[] | CachedGameList = accumulator.games;
    if (what === 'Families') {
      const offset = accumulator.offset ?? 0;
      const pastTheEnd = total === undefined ? accumulator.games.length === 0 : offset >= total;
      if (offset > 0 && pastTheEnd) {
        return;
      }

      value = { games: accumulator.games, ...(total !== undefined && { total }) };
    }

    void this.cache
      .set(cacheKey, value, this.searchCacheTTL)
      .catch((err) =>
        this.logger.warn(
          `${what} cache write failed for DataGateway ${gatewayId}: ${err instanceof Error ? err.message : err}`,
        ),
      );
  }

  /**
   * An UNAVAILABLE frame's message. A refusal to route says why, since it
   * names nothing about the DataGateway's own errors. Any other failure to
   * reach it stays a bare "not connected", and its detail goes to the log.
   */
  private unavailableMessage(gatewayId: string, err: unknown): string {
    return err instanceof GatewayRoutingRefusedError ? err.message : `DataGateway ${gatewayId} is not connected`;
  }

  /**
   * Wrapper to emit an error SearchGameResult in case of failures during fetch operations
   */
  private errorGameSearchResult(
    gatewayId: string,
    correlationId: string,
    message: string,
    status = proto.ResultStatus.RESULT_STATUS_ERROR,
  ): Observable<proto.SearchGameResult> {
    return of<proto.SearchGameResult>({
      correlationId,
      gatewayId,
      status,
      message,
    });
  }

  /**
   * Builds a RESULT_STATUS_RESULT frame for a single game, resolving its
   * inSystem/gameId dedup metadata fresh (the cache never stores it — it
   * changes over time). Shared by the live gateway stream, the cache-replay
   * path, and fetchExpansions so the frame shape lives in exactly one place.
   *
   * Its summary is sent as Markdown, converted from the DataGateway's content
   * format, as a stored description is (#714), so one renderer shows both.
   */
  private toResultFrame(
    gatewayId: string,
    correlationId: string,
    game: proto.GameSearchData,
    contentFormat: ContentFormat | null,
  ): Observable<proto.SearchGameResult> {
    const sent = { ...game, summary: convertToMarkdown(game.summary, contentFormat) };

    return from(this.resolveDedup(gatewayId, game.externalId)).pipe(
      map(({ inSystem, gameId }): proto.SearchGameResult => ({
        correlationId,
        gatewayId,
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: sent,
        inSystem,
        gameId,
      })),
    );
  }

  private resolveDedup(
    gatewayId: string,
    externalId: string,
  ): Observable<{ gameId: string | undefined; inSystem: boolean }> {
    return from(
      this.db.gameSource.findUnique({
        where: { gatewayId_externalId: { gatewayId, externalId } },
        select: { gameId: true },
      }),
    ).pipe(
      tap((source) => {
        this.logger.debug(
          `Resolved dedup for gateway ${gatewayId} and externalId ${externalId}: inSystem=${source !== null}, gameId=${
            source?.gameId
          }`,
        );
      }),
      map((source) => ({
        inSystem: source !== null,
        gameId: source?.gameId,
      })),
    );
  }

  /**
   * What a DataGateway is asked: the search, with its filter cut to the axes
   * the DataGateway's search narrows by, and its language in a code the
   * DataGateway accepts (#39).
   */
  private async gatewayRequest(
    gatewayId: string,
    request: proto.SearchGamesRequest,
    {
      filterableAxes,
      languageFormats,
    }: { filterableAxes: readonly SearchFilterAxis[]; languageFormats: SearchLanguageFormats },
  ): Promise<proto.GatewaySearchRequest> {
    const sentFilter = filterFor(request.filter, filterableAxes);

    return {
      correlationId: request.correlationId,
      query: request.query,
      limit: request.limit,
      offset: request.offset,
      searchLanguage: await this.searchLanguages.translate(gatewayId, request.searchLanguage, languageFormats),
      // A user is waiting on screen for a search (#925).
      trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      ...(sentFilter && { filter: sentFilter }),
    };
  }

  /**
   * The answer of a DataGateway whose coverage doesn't overlap the search's
   * filter: nothing it has can match, so it isn't asked, and its part of the
   * search ends at once.
   */
  private uncoveredSearch(gatewayId: string, correlationId: string): Observable<proto.SearchGameResult> {
    this.logger.debug(`Gateway ${gatewayId} covers nothing the search's filter names; not asking it`);

    return of<proto.SearchGameResult>({
      correlationId,
      gatewayId,
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
    });
  }

  /**
   * The answer of a DataGateway that can't apply a range the search names
   * (#869). It doesn't promise that its results carry the value, so none can
   * be counted on to pass, and asking would spend an upstream call on results
   * the server would likely drop. It isn't asked, and nothing is cached for it.
   */
  private unfilterableSearch(
    gatewayId: string,
    correlationId: string,
    axes: readonly SearchFilterAxis[],
  ): Observable<proto.SearchGameResult> {
    this.logger.debug(
      `Gateway ${gatewayId} doesn't declare ${axes.join(', ')}, which the search's filter names; not asking it`,
    );

    return of<proto.SearchGameResult>({
      correlationId,
      gatewayId,
      status: proto.ResultStatus.RESULT_STATUS_UNFILTERABLE,
    });
  }

  /**
   * Keyed by what the DataGateway was asked, so a filter on an axis it
   * doesn't narrow by shares the entry with the unfiltered search: the
   * filter applies to the entry on the way out instead. A publish year it
   * narrows by keys the entry too, and whether it keeps unknown years: a
   * search that keeps them mustn't replay one that had them left out (#719).
   * So do a player count and a play time it narrows by (#869). The query and
   * the search language are hashed, so the key's length doesn't follow theirs
   * (#1969). The language is the one the DataGateway is sent, so two tags it's
   * sent alike share the entry (#39).
   */
  private buildSearchCacheKey(gatewayId: string, request: proto.GatewaySearchRequest): string {
    return [
      this.searchCachePrefix,
      gatewayId,
      hashedKeyPart(request.query),
      hashedKeyPart(request.searchLanguage),
      request.limit ?? '',
      request.offset ?? '',
      request.filter?.platformTypes.join(',') ?? '',
      request.filter?.contentTypes.join(',') ?? '',
      request.filter?.publishYear?.min ?? '',
      request.filter?.publishYear?.max ?? '',
      request.filter?.publishYear?.includeUnknown ? 'u' : '',
      request.filter?.playerCount?.min ?? '',
      request.filter?.playerCount?.max ?? '',
      request.filter?.playerCount?.includeUnknown ? 'u' : '',
      request.filter?.playTime?.min ?? '',
      request.filter?.playTime?.max ?? '',
      request.filter?.playTime?.includeUnknown ? 'u' : '',
    ].join(':');
  }

  /**
   * Keyed by the DataGateway, the base game's external ID there and the
   * search language. The external ID and the search language are hashed
   * (#1969). The last two slots are for `limit` and `offset`, empty until the
   * request carries paging, so a later paged request is never answered with
   * the first page from the cache (#1067, #1092).
   */
  private buildExpansionsCacheKey(gatewayId: string, request: proto.FetchExpansionsRequest): string {
    return [
      this.expansionsCachePrefix,
      gatewayId,
      hashedKeyPart(request.baseExternalId),
      hashedKeyPart(request.searchLanguage),
      '',
      '',
    ].join(':');
  }

  /**
   * Keyed by the DataGateway, the family's external ID there, the search
   * language and the page, so each page of a family is cached apart (#1450).
   * The ID is hashed, as IGDB's carry their kind after a colon (#1395), and so
   * is the search language (#1969).
   */
  private buildFamiliesCacheKey(gatewayId: string, request: proto.FetchFamilyGamesRequest): string {
    return [
      this.familiesCachePrefix,
      gatewayId,
      hashedKeyPart(request.familyExternalId),
      hashedKeyPart(request.searchLanguage),
      request.limit,
      request.offset,
    ].join(':');
  }
}
