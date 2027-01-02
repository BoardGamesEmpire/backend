import type { DataGatewayDriver, DriverLogger, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import {
  GRPC_STATUS_INVALID_ARGUMENT,
  grpcStatusError,
  InvalidExternalIdError,
  trafficClassOf,
  unsupportedOperation,
} from '@boardgamesempire/gateway-driver-contract';
import type { TrafficClass, UpstreamBudget } from '@boardgamesempire/gateway-pacing';
import * as proto from '@boardgamesempire/proto-gateway';
import { randomUUID } from 'node:crypto';
import type { Observable } from 'rxjs';
import { concat, defer, EMPTY, forkJoin, from, merge, of, throwError } from 'rxjs';
import { catchError, endWith, expand, filter, map, mergeMap, reduce, shareReplay, tap } from 'rxjs/operators';
import type { IgdbRequest } from './client/igdb-client.interface';
import type { IgdbCredentials } from './igdb-caller';
import { IgdbCaller } from './igdb-caller';
import { IgdbThrottledError } from './igdb-throttled.error';
import {
  IGDB_CONTENT_TYPES,
  IGDB_PLATFORM_TYPES,
  toCategoryData,
  toGameData,
  toGameSearchData,
  toPlatformData,
  toSearchNarrowing,
} from './mappers/game.mapper';
import { toGatewayLanguageEntries } from './mappers/language.mapper';
import {
  countFamilyGamesRequest,
  fetchExpansionsRequest,
  fetchFamilyGamesRequest,
  fetchGameRequest,
  fetchGamesRequest,
  parseIgdbExternalId,
  searchGamesRequest,
} from './requests/game.requests';
import { IGDB_LIST_PAGE_SIZE, listGenresRequest, listPlatformsRequest } from './requests/vocabulary.requests';
import type { IgdbGame } from './types';

/** How many ids one FetchGames call takes unless the driver is given another limit (#928). */
export const DEFAULT_FETCH_GAMES_MAX_IDS = 50;

/** The most rows IGDB answers to one query, so the most ids one FetchGames call can take (#928). */
export const IGDB_MAX_ROWS_PER_QUERY = 500;

/** One FetchGames answer without the ids that name it. */
type FetchGamesAnswer = Omit<proto.FetchGamesResponse, 'correlationId' | 'externalId'>;

export interface IgdbDriverOptions {
  /** IGDB's API. Defaults to `https://api.igdb.com/v4`. */
  baseUrl?: string;

  /** What admits each query. Defaults to a budget of the driver's own, with the limits IGDB publishes (#1006). */
  budget?: UpstreamBudget;

  /**
   * Read on every request, so a new pair reaches a running driver (#1084).
   * The id and secret come as one pair per use.
   */
  credentials: () => IgdbCredentials;

  /** How the driver reaches IGDB and Twitch; it has no other way (#1082). */
  fetch: UpstreamFetch;

  /**
   * The most distinct external IDs one FetchGames call takes, from 1 to 500,
   * IGDB's limit on a query's rows. Defaults to 50 (#928).
   */
  fetchGamesMaxIds?: number;

  logger: DriverLogger;

  /** The driver's waits, which tests shorten. */
  timing?: {
    /** How long a 429 holds every query back, its own retry included. Defaults to 1 second. */
    rateLimitRetryMs?: number;
  };

  /** Where the access token comes from. Defaults to Twitch's endpoint. */
  tokenUrl?: string;

  /**
   * The version Ping reports. The gateway app passes the BGE version; a
   * plugin DataGateway passes its plugin manifest's, so a new plugin version
   * is interviewed again.
   */
  version: string;
}

/**
 * IGDB as a DataGateway (#1082). The IGDB gateway app hosts it as a remote
 * DataGateway, and a plugin DataGateway will load it too. Call {@link start}
 * before anything else: it fetches the first access token.
 */
export class IgdbDriver implements DataGatewayDriver {
  private readonly caller: IgdbCaller;
  private readonly fetchGamesMaxIds: number;

  constructor(private readonly options: IgdbDriverOptions) {
    this.fetchGamesMaxIds = options.fetchGamesMaxIds ?? DEFAULT_FETCH_GAMES_MAX_IDS;

    if (
      !Number.isInteger(this.fetchGamesMaxIds) ||
      this.fetchGamesMaxIds < 1 ||
      this.fetchGamesMaxIds > IGDB_MAX_ROWS_PER_QUERY
    ) {
      throw new RangeError(
        `fetchGamesMaxIds must be a whole number from 1 to ${IGDB_MAX_ROWS_PER_QUERY}, got ${this.fetchGamesMaxIds}`,
      );
    }

    this.caller = new IgdbCaller({
      budget: options.budget,
      fetch: options.fetch,
      credentials: options.credentials,
      tokenUrl: options.tokenUrl,
      baseUrl: options.baseUrl,
      logger: options.logger,
      rateLimitRetryMs: options.timing?.rateLimitRetryMs,
    });
  }

  private get logger(): DriverLogger {
    return this.options.logger;
  }

  /** Fetches the first access token; fails when the token endpoint refuses. */
  start(): Promise<void> {
    return this.caller.start();
  }

  ping(request: proto.GatewayPingRequest): Observable<proto.GatewayPingResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      timestampMs: BigInt(Date.now()),
      gatewayName: 'IgdbGateway',
      gatewayVersion: this.options.version,
    });
  }

  check(request: proto.HealthCheckRequest): Observable<proto.HealthCheckResponse> {
    this.logger.info(`Health check request from service: ${request.service}`);

    return of({
      status: proto.HealthCheckResponse_ServingStatus.SERVING,
    });
  }

  describe(request: proto.DescribeRequest): Observable<proto.DescribeResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      capabilities: [
        proto.Capability.CAPABILITY_SEARCH,
        proto.Capability.CAPABILITY_FETCH,
        proto.Capability.CAPABILITY_FETCH_GAMES,
        proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
        proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
        proto.Capability.CAPABILITY_LIST_LANGUAGES,
        // Its genres are the server's categories. IGDB has no mechanics (#718).
        proto.Capability.CAPABILITY_LIST_PLATFORMS,
        proto.Capability.CAPABILITY_LIST_CATEGORIES,
      ],

      coverage: {
        platformTypes: [...IGDB_PLATFORM_TYPES],
        contentTypes: [...IGDB_CONTENT_TYPES],
        gameTypes: [proto.GameType.GAME_TYPE_VIDEO_GAME],
      },

      /**
       * Search narrows by platform type and content type, through IGDB's game types and
       * platform types, and by publish year, through each game's first
       * release date, its year read in UTC (see toSearchNarrowing). Not by game type: every
       * result is a video game, so there is nothing to narrow (#1568).
       */
      filterableAxes: [
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
      ],
      languageCodeFormats: {
        acceptedRequestFormats: [
          proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
          proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_ISO_639_1,
        ],
        responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
        passthroughSearchLanguage: false,
      },

      /** IGDB's summaries, sent as descriptions too, are plain text. */
      contentFormat: proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,

      upstream: proto.Upstream.UPSTREAM_IGDB,

      /** One query holds this many ids; IGDB's own limit is 500 rows (#928). */
      fetchGamesMaxIds: this.fetchGamesMaxIds,
    });
  }

  listLanguages(request: proto.ListLanguagesRequest): Observable<proto.ListLanguagesResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      languages: toGatewayLanguageEntries(),
    });
  }

  /** Every platform IGDB has, mapped as a game's platforms are, so import finds each one linked (#718). */
  listPlatforms(request: proto.ListPlatformsRequest): Observable<proto.ListPlatformsResponse> {
    return this.listAll(listPlatformsRequest).pipe(
      map((platforms) => ({
        correlationId: request.correlationId ?? randomUUID(),
        platforms: platforms.map(toPlatformData),
      })),
    );
  }

  /** Every genre IGDB has, which the server stores as categories (#718). */
  listCategories(request: proto.ListCategoriesRequest): Observable<proto.ListCategoriesResponse> {
    return this.listAll(listGenresRequest).pipe(
      map((genres) => ({
        correlationId: request.correlationId ?? randomUUID(),
        categories: genres.map(toCategoryData),
      })),
    );
  }

  /** IGDB has no mechanics, so the driver declares none and answers UNIMPLEMENTED (#718). */
  listMechanics(_request: proto.ListMechanicsRequest): Observable<proto.ListMechanicsResponse> {
    return unsupportedOperation('ListMechanics');
  }

  /** IGDB has no user accounts, so the driver declares no lookup and answers UNIMPLEMENTED (#1226). */
  findUpstreamAccount(_request: proto.FindUpstreamAccountRequest): Observable<proto.FindUpstreamAccountResponse> {
    return unsupportedOperation('FindUpstreamAccount');
  }

  /** IGDB holds no products, so the driver declares none of the three and answers UNIMPLEMENTED (#1572). */
  searchProducts(_request: proto.SearchProductsRequest): Observable<proto.GatewayProductResult> {
    return unsupportedOperation('SearchProducts');
  }

  fetchProductsForGame(_request: proto.FetchProductsForGameRequest): Observable<proto.GatewayProductResult> {
    return unsupportedOperation('FetchProductsForGame');
  }

  fetchProduct(_request: proto.FetchProductRequest): Observable<proto.FetchProductResponse> {
    return unsupportedOperation('FetchProduct');
  }

  /**
   * Searches IGDB for the request's query, narrowed by its filter. A filter
   * nothing IGDB has can match ends the search at once, without asking IGDB.
   */
  searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    const narrowing = toSearchNarrowing(request.filter);

    if (!narrowing) {
      return of({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      } satisfies proto.GatewaySearchResult);
    }

    return this.caller
      .call(
        searchGamesRequest(request.query, request.limit ?? 20, request.offset ?? 0, narrowing),
        pacedTrafficClassOf(request),
      )
      .pipe(
        tap((games) =>
          this.logger.info(`searchGames found ${games.length} results for correlationId=${request.correlationId}`),
        ),

        mergeMap((games) => games),
        map((game) => ({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: toGameSearchData(game),
        })),

        endWith<proto.GatewaySearchResult>({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        }),

        catchError((err) => {
          // A search IGDB's limits held back ends throttled (#1770).
          if (err instanceof IgdbThrottledError) {
            this.logger.warn(`searchGames was throttled by IGDB for correlationId=${request.correlationId}`);

            return [
              {
                correlationId: request.correlationId,
                status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
                retryAfterMs: err.retryAfterMs,
              },
              { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
            ] satisfies proto.GatewaySearchResult[];
          }

          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`searchGames failed for correlationId=${request.correlationId}: ${message}`);

          return [
            {
              correlationId: request.correlationId,
              status: proto.ResultStatus.RESULT_STATUS_ERROR,
              message,
            } satisfies proto.GatewaySearchResult,
          ];
        }),
      );
  }

  /**
   * Several games in one IGDB query, up to `fetchGamesMaxIds` distinct ids
   * (#928). More are refused with INVALID_ARGUMENT, counted before any is
   * parsed, so a refusal never depends on which ids are well formed. An id that
   * doesn't parse answers NOT_FOUND on its own, as `fetchGame` does, and stays
   * out of the query (#970). A well-formed id the answer leaves out is
   * NOT_FOUND too, as for an update. A game that can't be read answers ERROR
   * for its id alone. A throttled call answers every id in it RATE_LIMITED,
   * with how long to wait. Any other failed call isn't about one game, so it
   * errors the stream, as the contract on `rpc FetchGames` says.
   */
  fetchGames(request: proto.FetchGamesRequest): Observable<proto.FetchGamesResponse> {
    return defer(() => {
      const externalIds = [...new Set(request.externalIds)];

      if (externalIds.length > this.fetchGamesMaxIds) {
        return throwError(() =>
          grpcStatusError(
            GRPC_STATUS_INVALID_ARGUMENT,
            `FetchGames takes at most ${this.fetchGamesMaxIds} external IDs; this call named ${externalIds.length}`,
          ),
        );
      }

      const answer = (externalId: string, rest: FetchGamesAnswer): proto.FetchGamesResponse => ({
        correlationId: request.correlationId,
        externalId,
        ...rest,
      });

      const notFound: proto.FetchGamesResponse[] = [];
      const asked = new Map<number, string>();

      for (const externalId of externalIds) {
        try {
          asked.set(parseIgdbExternalId(externalId), externalId);
        } catch (err) {
          if (!(err instanceof InvalidExternalIdError)) {
            throw err;
          }

          notFound.push(
            answer(externalId, { status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: err.message }),
          );
        }
      }

      if (asked.size === 0) {
        return from(notFound);
      }

      const games$ = this.caller.call(fetchGamesRequest([...asked.values()]), pacedTrafficClassOf(request)).pipe(
        mergeMap((games) => {
          const gamesById = new Map(games.map((game) => [game.id, game]));

          this.logger.info(
            `fetchGames found ${gamesById.size} of ${asked.size} externalIds, and left out ${notFound.length} malformed`,
          );

          return from(
            [...asked].map(([id, externalId]) =>
              answer(externalId, this.toFetchGamesAnswer(externalId, gamesById.get(id))),
            ),
          );
        }),

        catchError((err) => {
          if (err instanceof IgdbThrottledError) {
            this.logger.warn(`fetchGames was throttled by IGDB for ${asked.size} externalIds`);

            return from(
              [...asked.values()].map((externalId) =>
                answer(externalId, {
                  status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
                  retryAfterMs: err.retryAfterMs,
                }),
              ),
            );
          }

          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`fetchGames failed for ${asked.size} externalIds: ${message}`);

          return throwError(() => err);
        }),
      );

      // The malformed ids' answers go first, so they stand if the call fails.
      return concat(from(notFound), games$);
    });
  }

  /** One id's answer to FetchGames: its game, NOT_FOUND when IGDB's answer lacks it, or ERROR when it can't be read. */
  private toFetchGamesAnswer(externalId: string, game: IgdbGame | undefined): FetchGamesAnswer {
    if (!game) {
      return {
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        message: `No game found for externalId '${externalId}'`,
      };
    }

    try {
      return { status: proto.ResultStatus.RESULT_STATUS_RESULT, game: toGameData(game) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`fetchGames couldn't read externalId '${externalId}': ${message}`);

      return { status: proto.ResultStatus.RESULT_STATUS_ERROR, message };
    }
  }

  fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    // Deferred, so a malformed external ID, which fetchGameRequest refuses when
    // it's built, lands in catchError (#1067), which answers it NOT_FOUND (#970).
    const gameRequest$ = defer(() =>
      this.caller.call(fetchGameRequest(request.externalId), pacedTrafficClassOf(request)),
    ).pipe(
      tap((games) =>
        this.logger.info(`fetchGame found ${games.length} results for externalId '${request.externalId}'`),
      ),
      // Counted, so when nothing listens any more the request stops too, rather
      // than the share keeping it open (#1082).
      shareReplay({ bufferSize: 1, refCount: true }),
    );

    const noGames$ = gameRequest$.pipe(
      filter((games) => games.length === 0),
      map<IgdbGame[], proto.FetchGameResponse>(() => ({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        message: `No game found for externalId '${request.externalId}'`,
      })),
    );

    const game$ = gameRequest$.pipe(
      filter((games) => games.length > 0),
      map((games) => games[0]),
      map((game) => {
        const gameData = toGameData(game);
        this.logger.debug(
          `fetchGame mapped IGDB game to GameData: ${gameData.title} (externalId: ${gameData.externalId})`,
        );

        return {
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: gameData,
        } satisfies proto.FetchGameResponse;
      }),
    );

    return merge(noGames$, game$).pipe(
      catchError((err) => {
        // No game can have an ID that doesn't parse: a miss, not a failed call (#970).
        if (err instanceof InvalidExternalIdError) {
          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
            message: err.message,
          } satisfies proto.FetchGameResponse);
        }

        if (err instanceof IgdbThrottledError) {
          this.logger.warn(`fetchGame was throttled by IGDB for externalId '${request.externalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs,
          } satisfies proto.FetchGameResponse);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchGame failed for externalId '${request.externalId}': ${message}`);

        return of({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.FetchGameResponse);
      }),
    );
  }

  fetchExpansions(request: proto.FetchExpansionsRequest): Observable<proto.GatewaySearchResult> {
    // Deferred, as fetchGame's request is, so a malformed base external ID lands
    // in catchError, which ends the list with an ERROR frame (#1067).
    // Every page, so a game with more expansions than one page holds gets them all (#1092).
    return defer(() =>
      this.listAll((offset) => fetchExpansionsRequest(request.baseExternalId, offset), pacedTrafficClassOf(request)),
    ).pipe(
      mergeMap((games) => from(games)),
      map((game) => ({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: toGameSearchData(game),
      })),

      endWith<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      }),

      catchError((err) => {
        if (err instanceof IgdbThrottledError) {
          this.logger.warn(`fetchExpansions was throttled by IGDB for baseExternalId '${request.baseExternalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs,
          } satisfies proto.GatewaySearchResult);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchExpansions failed for baseExternalId '${request.baseExternalId}': ${message}`);

        return [
          {
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_ERROR,
            message,
          } satisfies proto.GatewaySearchResult,
        ];
      }),
    );
  }

  /**
   * Streams one page of a franchise's or a collection's games as RESULT
   * frames, then SOURCE_DONE with `total`, the number of games the family has
   * (#1450). IGDB pages by `offset`, sorted by id as the expansions' pager
   * does (#1092), and counts the games in a second call.
   *
   * The page and the count are asked together, and nothing is sent until both
   * have answered: an empty page with no total would read as the end of the
   * list. When either is throttled or fails, that frame is the whole answer and
   * the other call is stopped. An offset past the end answers SOURCE_DONE with
   * `total` and no game. A malformed family external ID answers an ERROR frame
   * (#1067).
   */
  fetchFamilyGames(request: proto.FetchFamilyGamesRequest): Observable<proto.GatewaySearchResult> {
    // Deferred, as fetchExpansions is: a malformed family external ID answers an ERROR frame (#1067).
    return defer(() => {
      const limit = Math.max(0, request.limit);
      const trafficClass = pacedTrafficClassOf(request);

      // IGDB reads a limit of 0 as no limit, so a page of no games is never asked for.
      const page$ = limit
        ? this.caller.call(
            fetchFamilyGamesRequest(request.familyExternalId, limit, Math.max(0, request.offset)),
            trafficClass,
          )
        : of<IgdbGame[]>([]);
      const total$ = this.caller.call(countFamilyGamesRequest(request.familyExternalId), trafficClass);

      return forkJoin([page$, total$]);
    }).pipe(
      mergeMap(([games, total]) =>
        from([
          ...games.map((game): proto.GatewaySearchResult => ({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RESULT,
            game: toGameSearchData(game),
          })),
          { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, total },
        ]),
      ),

      catchError((err) => {
        if (err instanceof IgdbThrottledError) {
          this.logger.warn(`fetchFamilyGames was throttled by IGDB for familyExternalId '${request.familyExternalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs,
          } satisfies proto.GatewaySearchResult);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchFamilyGames failed for familyExternalId '${request.familyExternalId}': ${message}`);

        return of({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.GatewaySearchResult);
      }),
    );
  }

  /** Nothing to release: the driver holds no connection, and the fetch it was handed isn't its own (#1082). */
  dispose(): void {
    return undefined;
  }

  /**
   * Every row of an IGDB list, asked a page at a time until a page comes back
   * short. The proto requires a list to be complete, so a page that fails
   * fails the whole list rather than answering part of it (#718). A list whose
   * request carries no traffic class is live, so its pages wait for room (#1006).
   */
  private listAll<T>(page: (offset: number) => IgdbRequest<T[]>, trafficClass: TrafficClass = 'live'): Observable<T[]> {
    const ask = (offset: number) =>
      this.caller.call(page(offset), trafficClass).pipe(map((rows) => ({ offset, rows })));

    return ask(0).pipe(
      expand(({ offset, rows }) => (rows.length < IGDB_LIST_PAGE_SIZE ? EMPTY : ask(offset + IGDB_LIST_PAGE_SIZE))),
      reduce((all: T[], { rows }) => all.concat(rows), []),
    );
  }
}

/** The traffic class a request asks for, as the budget names it (#1006). */
const pacedTrafficClassOf = (request: { trafficClass?: proto.TrafficClass }): TrafficClass =>
  trafficClassOf(request) === proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND ? 'background' : 'live';
