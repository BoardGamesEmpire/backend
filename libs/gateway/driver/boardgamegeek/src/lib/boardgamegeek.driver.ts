import type { DataGatewayDriver, DriverLogger, UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import {
  GRPC_STATUS_INVALID_ARGUMENT,
  grpcStatusError,
  InvalidExternalIdError,
  invalidUpstreamAccountKey,
  upstreamAccountKeyOf,
} from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { randomUUID } from 'node:crypto';
import type { Observable } from 'rxjs';
import { concat, defer, EMPTY, forkJoin, from, merge, of, throwError } from 'rxjs';
import { catchError, concatMap, endWith, map, mergeMap, tap, timeout, toArray } from 'rxjs/operators';
import { BggCaller, DEFAULT_RATE_LIMIT_RETRY_MS, isRateLimit } from './bgg-caller';
import { bggNumberOf, isBggId, parseBggGameId, parseBggId } from './bgg-id';
import { createBggClient } from './client/bgg-client';
import type { BggRequest } from './client/bgg-client.interface';
import {
  BggLinkType,
  BggThingType,
  DEFAULT_BGG_SEARCH_TYPES,
  DEFAULT_SEARCH_LIMIT,
  MAX_THINGS_PER_BATCH,
} from './constants';
import { decodeText } from './mappers/decode-text';
import {
  getOutboundExpansionIds,
  isInbound,
  rpgLineItemToGameSearchData,
  rpgLineToGameData,
  searchItemToGameSearchData,
  TABLETOP_PLATFORM,
  thingToGameData,
  thingToGameSearchData,
  toContentTypes,
  toFamilyData,
  toSearchTypes,
} from './mappers/game.mapper';
import { toGatewayLanguageEntries } from './mappers/language.mapper';
import {
  asksForAccessories,
  getAccessoryIds,
  keepsAccessories,
  keepsRpgProducts,
  PRODUCT_THING_TYPES,
  RPG_PRODUCT_THING_TYPES,
  searchItemToProductSearchData,
  thingToProductData,
  thingToProductSearchData,
  toProductThingTypes,
} from './mappers/product.mapper';
import { toCategoryList, toMechanicList } from './mappers/taxonomy.mapper';
import { ProductIdsCache } from './product-ids.cache';
import type { BggGameSearchItem, ThingFetchOptions } from './requests/game.requests';
import {
  chunk,
  fetchFamilyRequest,
  fetchRpgLineItemIdsRequest,
  fetchRpgLinesRequest,
  fetchThingRequest,
  fetchThingsRequest,
  isRpgLineItem,
  publishYearMatcher,
  searchGamesRequest,
  searchProductsRequest,
} from './requests/game.requests';
import { findUserRequest } from './requests/user.requests';
import type { BggFamily, BggFamilyId, BggRpgLine, BggThing, BggThingId, BggThingSearchItem, BggUser } from './types';

const FETCH_GAME_TYPES = [BggThingType.BoardGame, BggThingType.BoardGameExpansion] as const;
const EXPANSION_BATCH_TYPES = [BggThingType.BoardGameExpansion] as const;

/** One FetchGames answer, before the request's correlationId is put on it. */
type FetchGamesAnswer = Omit<proto.FetchGamesResponse, 'correlationId'>;

/** What search asks `/thing` for to fill a page's results in: ratings, and no versions (#880). */
const SEARCH_THING_OPTIONS: ThingFetchOptions = { stats: 1, versions: 0, types: FETCH_GAME_TYPES };

/** What a product list asks `/thing` for to fill a page's results in: ratings, and no versions (#1576). */
const productListOptions = (types: readonly BggThingType[]): ThingFetchOptions => ({ stats: 1, versions: 0, types });

/** A search result as a product, and whether its kind is known: search's type says it for all but an RPG item (#1576). */
const toProductResult = (item: BggThingSearchItem, thing?: BggThing) => ({
  product: searchItemToProductSearchData(item, thing),
  kindKnown:
    thing !== undefined || item.type === BggThingType.RpgIssue || item.type === BggThingType.BoardGameAccessory,
});

/** A product as a list frame. `filteredAfterPaging` is only ever set on SOURCE_DONE (#1576). */
const productFrame = (correlationId: string, product: proto.ProductSearchData): proto.GatewayProductResult => ({
  correlationId,
  status: proto.ResultStatus.RESULT_STATUS_RESULT,
  product,
  filteredAfterPaging: false,
});

/**
 * The end of a product list: how many products it has before `productKinds`
 * narrows them, and whether kinds narrowed a page already cut (#1576).
 */
const productsDone = (
  correlationId: string,
  total: number,
  filteredAfterPaging: boolean,
): proto.GatewayProductResult => ({
  correlationId,
  status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
  total,
  filteredAfterPaging,
});

/**
 * Whether a thing names the line as one it belongs to. BGG lists a line's
 * settings and other lines among its items, under ids that are other things, so
 * a thing a line's page answers with must link back to that line (#1576).
 */
const linksToLine = (thing: BggThing, lineId: BggFamilyId): boolean =>
  (thing.links ?? []).some(
    (link) => link.type === BggLinkType.Rpg && !isInbound(link.inbound) && link.id === bggNumberOf(lineId),
  );

/** Whether a product is of a kind asked for, none meaning every kind. */
const isAskedKind = (kinds: readonly proto.ProductKind[], product: proto.ProductSearchData): boolean =>
  kinds.length === 0 || kinds.includes(product.kind);

/**
 * How long after a search begins its page's batches of details may run before
 * their results go out as search found them. The page waits on every batch,
 * so a stalled one would hold back results search already has (#880).
 *
 * It counts from the start of the search because the api's REST search stops
 * listening 15 seconds in (`GameSearchService.searchExternal`), and search can
 * use much of that: the client waits 6 seconds on each 202 from BGG. This
 * leaves the results time to reach the api. A batch of 20 was measured at about
 * half a second, so a quick search leaves room for a rate limit's retry or a 202.
 */
const SEARCH_THINGS_DEADLINE_MS = 12_000;

/** BGG's profile page for a user, which the account's profile address names. */
const profileUrlOf = (name: string): string => `https://boardgamegeek.com/user/${encodeURIComponent(name)}`;

/**
 * A failed lookup as its log line names it: the error's name, and its code
 * when it has one. A failed call's message can quote the request's address,
 * whose query carries the username, as a plugin's fetch does when it times
 * out (#1226).
 */
const failureKind = (err: unknown): string => {
  if (!(err instanceof Error)) {
    return typeof err;
  }

  const code =
    'code' in err && (typeof err.code === 'number' || typeof err.code === 'string') ? `, code ${err.code}` : '';

  return `${err.name}${code}`;
};

/** The account for a user, its name decoded once from the entities BGG encodes it with (#716). */
const toUpstreamAccount = (user: BggUser): proto.UpstreamAccountData => {
  const name = decodeText(user.name);

  return { externalId: name, displayName: name, profileUrl: profileUrlOf(name) };
};

export interface BoardGameGeekDriverOptions {
  /** BGG's API key, read on every request, so a new key reaches a running driver (#1084). */
  apiKey: () => string;

  /** BGG's XML API 2. Defaults to `https://boardgamegeek.com/xmlapi2`. */
  baseUrl?: string;

  /** How the driver reaches BGG; it has no other way (#1082). */
  fetch: UpstreamFetch;

  logger: DriverLogger;

  /** The driver's waits, which tests shorten. Each defaults to what BGG needs. */
  timing?: {
    /** How many times to ask again after a 202. Defaults to 5. */
    acceptedRetries?: number;

    /** The wait before asking again after a 202. Defaults to 6 seconds. */
    acceptedRetryMs?: number;

    /** The wait before retrying a 429 whose `Retry-After` names none. Defaults to 2 seconds. */
    rateLimitRetryMs?: number;

    /** How long from a search's start its details may take. Defaults to 12 seconds. */
    searchThingsDeadlineMs?: number;
  };

  /**
   * The version Ping reports. The gateway app passes the BGE version; a
   * plugin DataGateway passes its plugin manifest's, so a new plugin version
   * is interviewed again.
   */
  version: string;
}

/**
 * BoardGameGeek as a DataGateway (#1082). The BoardGameGeek gateway app hosts
 * it as a remote DataGateway, and a plugin DataGateway will load it too.
 */
export class BoardGameGeekDriver implements DataGatewayDriver {
  private readonly caller: BggCaller;
  private readonly productIds = new ProductIdsCache();
  private readonly rateLimitRetryMs: number;
  private readonly searchThingsDeadlineMs: number;

  constructor(private readonly options: BoardGameGeekDriverOptions) {
    const { timing } = options;

    const client = createBggClient({
      fetch: options.fetch,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      acceptedRetryMs: timing?.acceptedRetryMs,
      acceptedRetries: timing?.acceptedRetries,
    });

    // A throttled lookup reports the wait the caller's own retry used.
    this.rateLimitRetryMs = timing?.rateLimitRetryMs ?? DEFAULT_RATE_LIMIT_RETRY_MS;
    this.caller = new BggCaller(client, options.logger, { rateLimitRetryMs: this.rateLimitRetryMs });
    this.searchThingsDeadlineMs = timing?.searchThingsDeadlineMs ?? SEARCH_THINGS_DEADLINE_MS;
  }

  private get logger(): DriverLogger {
    return this.options.logger;
  }

  ping(request: proto.GatewayPingRequest): Observable<proto.GatewayPingResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      timestampMs: BigInt(Date.now()),
      gatewayName: 'BoardGameGeekGateway',
      gatewayVersion: this.options.version,
    } satisfies proto.GatewayPingResponse);
  }

  check(request: proto.HealthCheckRequest): Observable<proto.HealthCheckResponse> {
    this.logger.info(`Health check request from service: ${request.service}`);

    return of({
      status: proto.HealthCheckResponse_ServingStatus.SERVING,
    } satisfies proto.HealthCheckResponse);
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
        proto.Capability.CAPABILITY_LIST_PLATFORMS,
        proto.Capability.CAPABILITY_LIST_CATEGORIES,
        proto.Capability.CAPABILITY_LIST_MECHANICS,
        proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
        proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
        proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
        proto.Capability.CAPABILITY_FETCH_PRODUCT,
      ],

      /** The kinds of thing search and fetch ask BGG for, as the game mapper types them. */
      coverage: {
        platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
        contentTypes: toContentTypes([...DEFAULT_BGG_SEARCH_TYPES, ...FETCH_GAME_TYPES, ...EXPANSION_BATCH_TYPES]),
        // Every thing it asks for is a board game, and every RPG line a tabletop RPG (#1568, #1575).
        gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME, proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME],
      },

      /**
       * Search narrows by content type and game type through what it asks BGG
       * for (#1575). Its coverage is tabletop alone, which settles platform type. It
       * narrows by publish year too: BGG pages in memory, so the range applies
       * before paging and pages fill with games in it (#719).
       */
      filterableAxes: [
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
      ],

      /**
       * BGG accepts and emits English language display names ("English",
       * "Afrikaans"); not BCP 47 or ISO codes.
       */
      languageCodeFormats: {
        acceptedRequestFormats: [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME],
        responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME,
        passthroughSearchLanguage: false,
      },

      /** BGG's descriptions carry no markup. */
      contentFormat: proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,

      upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,

      /** One `/thing` call holds this many ids, BGG's own limit (#928). */
      fetchGamesMaxIds: MAX_THINGS_PER_BATCH,
    } satisfies proto.DescribeResponse);
  }

  listLanguages(request: proto.ListLanguagesRequest): Observable<proto.ListLanguagesResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      languages: toGatewayLanguageEntries(),
    } satisfies proto.ListLanguagesResponse);
  }

  /** Its one platform, Tabletop, which every game it sends is on (#718). */
  listPlatforms(request: proto.ListPlatformsRequest): Observable<proto.ListPlatformsResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      platforms: [TABLETOP_PLATFORM],
    } satisfies proto.ListPlatformsResponse);
  }

  /** Its categories, from the table copied from BGG's browse page, since its API lists none (#839). */
  listCategories(request: proto.ListCategoriesRequest): Observable<proto.ListCategoriesResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      categories: toCategoryList(),
    } satisfies proto.ListCategoriesResponse);
  }

  /** Its mechanics, from the table copied from BGG's browse page, since its API lists none (#839). */
  listMechanics(request: proto.ListMechanicsRequest): Observable<proto.ListMechanicsResponse> {
    return of({
      correlationId: request.correlationId ?? randomUUID(),
      mechanics: toMechanicList(),
    } satisfies proto.ListMechanicsResponse);
  }

  /**
   * Searches BGG for the request's query. A filter on game types and content
   * types narrows what search keeps (`toSearchTypes`), and RPG lines are asked
   * for only when they're kept (#1575). BGG is asked for both thing types when
   * either is kept, since it labels expansions as base games in a base-game
   * search (#777). A Bundle filter keeps `boardgame` things, since a bundle is
   * one that lists contents; the server drops the results that aren't bundles
   * (#1394). A filter that leaves nothing BGG has ends the search at once,
   * without asking BGG. A publish-year range narrows the games it keeps before
   * they're paged (#719). Each page's results are filled in from their things
   * and RPG lines, and a failed lookup sends them as search found them (#880).
   */
  searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    const limit = request.limit ?? undefined;
    const offset = request.offset ?? undefined;
    const types = toSearchTypes(request.filter ?? undefined);

    if (types.length === 0) {
      return of({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      } satisfies proto.GatewaySearchResult);
    }

    const search = searchGamesRequest(request.query, limit, offset, types, request.filter?.publishYear);
    const detailsDeadline = new Date(Date.now() + this.searchThingsDeadlineMs);

    return this.caller.call(search).pipe(
      tap((items) =>
        this.logger.info(`searchGames found ${items.length} results for correlationId=${request.correlationId}`),
      ),

      mergeMap((items) => this.withDetails(items, request.correlationId, detailsDeadline)),
      map(
        (game) =>
          ({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RESULT,
            game,
          }) satisfies proto.GatewaySearchResult,
      ),

      endWith<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      }),

      catchError((err) => {
        // A 429 the caller's retry couldn't absorb ends the search throttled (#1770).
        if (isRateLimit(err)) {
          this.logger.warn(`searchGames was throttled by BGG for correlationId=${request.correlationId}`);

          return [
            {
              correlationId: request.correlationId,
              status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
              retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
            },
            { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
          ] satisfies proto.GatewaySearchResult[];
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`searchGames failed for correlationId=${request.correlationId}: ${failureKind(err)}`);

        return of({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.GatewaySearchResult);
      }),
    );
  }

  /**
   * A page's results in search order, each filled in from its thing (#880) or
   * its RPG line (#1575). A result whose details BGG didn't answer for, or
   * that can't be read, goes out as search found it.
   */
  private withDetails(
    items: BggGameSearchItem[],
    correlationId: string,
    deadline: Date,
  ): Observable<proto.GameSearchData> {
    const lineIds: BggFamilyId[] = [];
    const thingIds: BggThingId[] = [];

    for (const item of items) {
      if (isRpgLineItem(item)) {
        lineIds.push(item.id);
      } else {
        thingIds.push(item.id);
      }
    }

    return forkJoin({
      linesById: this.detailsById<BggRpgLine>(lineIds, fetchRpgLinesRequest, correlationId, deadline),
      thingsById: this.detailsById<BggThing>(
        thingIds,
        (batch) => fetchThingsRequest(batch, SEARCH_THING_OPTIONS),
        correlationId,
        deadline,
      ),
    }).pipe(
      mergeMap(({ linesById, thingsById }) =>
        items.map((item) =>
          isRpgLineItem(item)
            ? this.fillIn(item, linesById.get(item.id), rpgLineItemToGameSearchData, correlationId)
            : this.fillIn(item, thingsById.get(item.id), searchItemToGameSearchData, correlationId),
        ),
      ),
    );
  }

  /**
   * What BGG answers for a page's ids, by id. They're asked for in batches of
   * MAX_THINGS_PER_BATCH, all at once, each through its own `caller.call` and
   * so its own retry boundary. A batch that still fails or runs out of time
   * logs a warning and adds nothing, leaving the other batches' alone; an id
   * BGG's answer leaves out is logged too. No ids ask BGG nothing, and neither
   * does a search that used up the time (#880).
   */
  private detailsById<Item extends { id: string }>(
    ids: readonly Item['id'][],
    toRequest: (batch: Item['id'][]) => BggRequest<Item[]>,
    correlationId: string,
    deadline: Date,
    operation = 'searchGames',
  ): Observable<Map<Item['id'], Item>> {
    return from(chunk(ids, MAX_THINGS_PER_BATCH)).pipe(
      mergeMap((batch) =>
        this.callBefore(deadline, toRequest(batch)).pipe(
          tap((items) => {
            const answered = new Set(items.map((item) => item.id));
            const missing = batch.filter((id) => !answered.has(id));

            if (missing.length > 0) {
              this.logger.warn(
                `${operation} sent results without details for correlationId=${correlationId}: BGG left out ${missing.join(', ')}`,
              );
            }
          }),

          catchError((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `${operation} sent results without details for correlationId=${correlationId}: ${message}`,
            );

            return of<Item[]>([]);
          }),
        ),
      ),
      toArray(),
      map((answers) => new Map(answers.flat().map((item) => [item.id, item]))),
    );
  }

  /** A call for a batch's details, failing at the deadline, without asking BGG if it has passed (#880). */
  private callBefore<T>(deadline: Date, request: BggRequest<T>): Observable<T> {
    if (Date.now() >= deadline.getTime()) {
      return throwError(() => new Error('search left no time to ask for details'));
    }

    return this.caller.call(request).pipe(timeout({ first: deadline }));
  }

  /**
   * A result filled in from its details, or as search found it when they
   * can't be read: one game's details shouldn't fail a search that succeeded
   * (#880).
   */
  private fillIn<Item extends BggGameSearchItem, Details, Data>(
    item: Item,
    details: Details | undefined,
    toData: (item: Item, details?: Details) => Data,
    correlationId: string,
    operation = 'searchGames',
  ): Data {
    try {
      return toData(item, details);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `${operation} sent results without details for correlationId=${correlationId}: couldn't read ${item.id}: ${message}`,
      );

      return toData(item);
    }
  }

  /**
   * Several games at once, up to MAX_THINGS_PER_BATCH distinct ids (#928).
   * More are refused with INVALID_ARGUMENT, counted before any is parsed, so a
   * refusal never depends on which ids are well formed. An id that isn't a
   * well-formed game id answers NOT_FOUND on its own, as `fetchGame` does, and
   * is never asked for (#970, #1567).
   *
   * Things are asked for in one call and RPG lines in another, since BGG
   * answers for them at different endpoints (#1575). A call that fails can't
   * take the other's answers with it: they're sent first, and then the stream
   * errors, as the contract on `rpc FetchGames` says a failed call does.
   */
  fetchGames(request: proto.FetchGamesRequest): Observable<proto.FetchGamesResponse> {
    return defer(() => {
      const externalIds = [...new Set(request.externalIds)];

      if (externalIds.length > MAX_THINGS_PER_BATCH) {
        return throwError(() =>
          grpcStatusError(
            GRPC_STATUS_INVALID_ARGUMENT,
            `FetchGames takes at most ${MAX_THINGS_PER_BATCH} external IDs; this call named ${externalIds.length}`,
          ),
        );
      }

      const notFound: FetchGamesAnswer[] = [];
      const lineIds: BggFamilyId[] = [];
      const thingIds: BggThingId[] = [];

      for (const externalId of externalIds) {
        try {
          const id = parseBggGameId(externalId);

          if (isBggId('family', id)) {
            lineIds.push(id);
          } else {
            thingIds.push(id);
          }
        } catch (err) {
          if (!(err instanceof InvalidExternalIdError)) {
            throw err;
          }

          notFound.push({ externalId, status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: err.message });
        }
      }

      if (notFound.length > 0) {
        this.logger.info(`fetchGames left out ${notFound.length} malformed externalIds`);
      }

      const failures: unknown[] = [];
      const holdFailure = (answers$: Observable<FetchGamesAnswer>): Observable<FetchGamesAnswer> =>
        answers$.pipe(
          catchError((err: unknown) => {
            failures.push(err);
            return EMPTY;
          }),
        );

      const things$ = this.fetchGamesInOneCall(
        thingIds,
        fetchThingsRequest(thingIds, { stats: 1, versions: 1, types: FETCH_GAME_TYPES }),
        thingToGameData,
      );
      const lines$ = this.fetchGamesInOneCall(lineIds, fetchRpgLinesRequest(lineIds), rpgLineToGameData);

      // The malformed ids' answers go first, so they stand if a call fails.
      return concat(
        from(notFound),
        merge(holdFailure(things$), holdFailure(lines$)),
        defer(() => (failures.length > 0 ? throwError(() => failures[0]) : EMPTY)),
      ).pipe(map((answer) => ({ correlationId: request.correlationId, ...answer })));
    });
  }

  /**
   * An answer for each of `ids` from one call to BGG, or none, without a call,
   * for no ids. An id BGG's answer leaves out is NOT_FOUND, and one whose game
   * can't be read is an ERROR for that id alone. A throttled call answers every
   * id in it RATE_LIMITED, with the wait BGG asked for. Any other failed call
   * isn't about one game, so it errors.
   */
  private fetchGamesInOneCall<Item extends { id: string }>(
    ids: readonly Item['id'][],
    request: BggRequest<Item[]>,
    toGameData: (item: Item) => proto.GameData,
  ): Observable<FetchGamesAnswer> {
    if (ids.length === 0) {
      return EMPTY;
    }

    return this.caller.call(request).pipe(
      mergeMap((items) => {
        const itemsById = new Map(items.map((item) => [item.id, item]));
        this.logger.info(`fetchGames resolved ${itemsById.size} of ${ids.length} externalIds`);

        return ids.map((externalId) => this.toFetchGamesAnswer(externalId, itemsById.get(externalId), toGameData));
      }),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn(`fetchGames was throttled by BGG for ${ids.length} externalIds`);

          return ids.map((externalId) => ({
            externalId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
          }));
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchGames failed for ${ids.length} externalIds: ${message}`);

        return throwError(() => err);
      }),
    );
  }

  /** One id's answer to FetchGames: its game, NOT_FOUND when BGG's answer lacks it, or ERROR when it can't be read. */
  private toFetchGamesAnswer<Item>(
    externalId: string,
    item: Item | undefined,
    toGameData: (item: Item) => proto.GameData,
  ): FetchGamesAnswer {
    if (!item) {
      return {
        externalId,
        status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
        message: `No game found for externalId '${externalId}'`,
      };
    }

    try {
      return { externalId, status: proto.ResultStatus.RESULT_STATUS_RESULT, game: toGameData(item) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`fetchGames couldn't read externalId '${externalId}': ${message}`);

      return { externalId, status: proto.ResultStatus.RESULT_STATUS_ERROR, message };
    }
  }

  /**
   * One page of the products BGG finds for a query: RPG books, accessories and
   * magazine issues (#1576), and board game accessories (#1580). The publish
   * year applies before paging; the kinds asked for apply to the page already
   * cut, since only a product's details say its kind, so SOURCE_DONE counts the
   * products before them and says so. Search does say which are board game
   * accessories: kinds that leave those out put them last, and their details
   * aren't asked for. A result whose details BGG didn't answer is sent as
   * found, or left out when kinds were asked for and its kind is unknown.
   */
  searchProducts(request: proto.SearchProductsRequest): Observable<proto.GatewayProductResult> {
    const { correlationId } = request;
    const filter = request.filter ?? undefined;

    const kinds = request.productKinds ?? [];
    const types = toProductThingTypes(filter, kinds);

    if (types.length === 0) {
      return of(productsDone(correlationId, 0, false));
    }

    const offset = Math.max(0, request.offset ?? 0);
    const limit = Math.max(0, request.limit ?? DEFAULT_SEARCH_LIMIT);
    const detailsDeadline = new Date(Date.now() + this.searchThingsDeadlineMs);
    const dropsAccessories = !asksForAccessories(kinds);
    const search = searchProductsRequest(request.query, types, filter?.publishYear, dropsAccessories);
    const canBeSent = (item: BggThingSearchItem) => !dropsAccessories || item.type !== BggThingType.BoardGameAccessory;

    return this.caller.call(search).pipe(
      tap((items) =>
        this.logger.info(`searchProducts found ${items.length} results for correlationId=${correlationId}`),
      ),

      mergeMap((items) =>
        this.productDetails(
          items.slice(offset, offset + limit).filter(canBeSent),
          types,
          correlationId,
          detailsDeadline,
          kinds,
        ).pipe(
          mergeMap((products) =>
            from([
              ...products.map((product) => productFrame(correlationId, product)),
              productsDone(correlationId, items.length, kinds.length > 0),
            ]),
          ),
        ),
      ),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn(`searchProducts was throttled by BGG for correlationId=${correlationId}`);

          return from([
            {
              correlationId,
              status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
              retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
              filteredAfterPaging: false,
            },
            { correlationId, status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE, filteredAfterPaging: false },
          ] satisfies proto.GatewayProductResult[]);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`searchProducts failed for correlationId=${correlationId}: ${failureKind(err)}`);

        return of({
          correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
          filteredAfterPaging: false,
        } satisfies proto.GatewayProductResult);
      }),
    );
  }

  /** A page's products in search order, filled in from their things, of the kinds asked for (#1576). */
  private productDetails(
    items: readonly BggThingSearchItem[],
    types: readonly BggThingType[],
    correlationId: string,
    deadline: Date,
    kinds: readonly proto.ProductKind[],
  ): Observable<proto.ProductSearchData[]> {
    return this.detailsById<BggThing>(
      items.map((item) => item.id),
      (batch) => fetchThingsRequest(batch, productListOptions(types)),
      correlationId,
      deadline,
      'searchProducts',
    ).pipe(
      map((thingsById) =>
        items.flatMap((item) => {
          const { product, kindKnown } = this.fillIn(
            item,
            thingsById.get(item.id),
            toProductResult,
            correlationId,
            'searchProducts',
          );

          return (kinds.length === 0 || kindKnown) && isAskedKind(kinds, product) ? [product] : [];
        }),
      ),
    );
  }

  /**
   * One page of a game's products, then SOURCE_DONE with the number of things
   * the game lists as `total`: an RPG line's books, accessories and issues
   * (#1576), or a board game's accessories (#1580). The game's list is read
   * once and cached, and BGG is asked for the page's things only, in the list's
   * own order. Neither the list nor the ids say a thing's kind or
   * year, so both narrow the page already cut; so does anything BGG left out,
   * such as a board game, and the list goes on until `offset + limit >= total`.
   * The page is sent whole or not at all, and a throttled one is a lone
   * RATE_LIMITED frame.
   */
  fetchProductsForGame(request: proto.FetchProductsForGameRequest): Observable<proto.GatewayProductResult> {
    const { correlationId, gameExternalId } = request;

    return defer(() => {
      const gameId = parseBggGameId(gameExternalId);
      const filter = request.filter ?? undefined;

      if (isBggId('family', gameId)) {
        return keepsRpgProducts(filter)
          ? this.productIds
              .get(gameId, () => this.caller.call(fetchRpgLineItemIdsRequest(gameId)))
              .pipe(
                mergeMap((ids) =>
                  this.productPageFrames(request, ids, RPG_PRODUCT_THING_TYPES, (thing) => linksToLine(thing, gameId)),
                ),
              )
          : of([productsDone(correlationId, 0, false)]);
      }

      return keepsAccessories(filter, request.productKinds ?? [])
        ? this.productIds
            .get(gameId, () => this.accessoryIds(gameId))
            .pipe(
              mergeMap((ids) => this.productPageFrames(request, ids, [BggThingType.BoardGameAccessory], () => true)),
            )
        : of([productsDone(correlationId, 0, false)]);
    }).pipe(
      mergeMap((frames) => from(frames)),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn(`fetchProductsForGame was throttled by BGG for gameExternalId '${gameExternalId}'`);

          return of({
            correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
            filteredAfterPaging: false,
          } satisfies proto.GatewayProductResult);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchProductsForGame failed for gameExternalId '${gameExternalId}': ${message}`);

        return of({
          correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
          filteredAfterPaging: false,
        } satisfies proto.GatewayProductResult);
      }),
    );
  }

  /** A board game's accessories, or undefined when BGG has no such game (#1580). */
  private accessoryIds(gameId: BggThingId): Observable<BggThingId[] | undefined> {
    return this.caller
      .call(fetchThingRequest(gameId, { types: FETCH_GAME_TYPES, versions: 0 }))
      .pipe(map((game) => game && getAccessoryIds(game)));
  }

  /**
   * The frames of one page of a game's products, given the ids the game lists.
   * BGG is asked for the page's ids as `types`, and `belongs` drops an answer
   * that isn't the game's (#1576).
   */
  private productPageFrames(
    request: proto.FetchProductsForGameRequest,
    ids: readonly BggThingId[] | undefined,
    types: readonly BggThingType[],
    belongs: (thing: BggThing) => boolean,
  ): Observable<proto.GatewayProductResult[]> {
    const { correlationId } = request;
    const kinds = request.productKinds ?? [];

    if (!ids) {
      this.logger.info(`fetchProductsForGame found no game for gameExternalId '${request.gameExternalId}'`);
      return of([productsDone(correlationId, 0, kinds.length > 0)]);
    }

    const offset = Math.max(0, request.offset);
    const pageIds = ids.slice(offset, offset + Math.max(0, request.limit));
    const done = productsDone(correlationId, ids.length, kinds.length > 0);

    this.logger.info(
      `fetchProductsForGame found ${ids.length} things for gameExternalId '${request.gameExternalId}', asking for ${pageIds.length}`,
    );

    if (pageIds.length === 0) {
      return of([done]);
    }

    const position = new Map(pageIds.map((id, index) => [id, index]));
    const inYearRange = publishYearMatcher(request.filter?.publishYear);

    return from(chunk(pageIds, MAX_THINGS_PER_BATCH)).pipe(
      concatMap((batch) => this.caller.call(fetchThingsRequest(batch, productListOptions(types)))),
      toArray(),
      map((batches) => {
        const things = batches
          .flat()
          // By the list's order, whatever order BGG answers a batch in, and
          // nothing the page didn't ask for.
          .filter((thing) => position.has(thing.id) && belongs(thing))
          .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));

        this.logger.debug(
          `fetchProductsForGame left ${pageIds.length - things.length} things out of a page for gameExternalId '${request.gameExternalId}'`,
        );

        return [
          ...things
            .map((thing) => thingToProductSearchData(thing))
            .filter((product) => inYearRange({ yearpublished: product.yearPublished }))
            .filter((product) => isAskedKind(kinds, product))
            .map((product) => productFrame(correlationId, product)),
          done,
        ];
      }),
    );
  }

  /**
   * One product, from `/thing`, with every version BGG knows (#1576). Only an
   * RPG item's, issue's or accessory's own ID finds one: BGG answers a thing of
   * another type with nothing, and a line's or a version's ID isn't asked about.
   */
  fetchProduct(request: proto.FetchProductRequest): Observable<proto.FetchProductResponse> {
    const { correlationId, externalId } = request;
    const notFound = (message: string): proto.FetchProductResponse => ({
      correlationId,
      status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
      message,
    });

    return defer(() =>
      this.caller.call(
        fetchThingRequest(parseBggId('thing', externalId), { stats: 1, versions: 1, types: PRODUCT_THING_TYPES }),
      ),
    ).pipe(
      tap((thing) =>
        this.logger.info(`fetchProduct ${thing ? 'resolved' : 'returned no result for'} externalId '${externalId}'`),
      ),

      map((thing): proto.FetchProductResponse =>
        thing
          ? { correlationId, status: proto.ResultStatus.RESULT_STATUS_RESULT, product: thingToProductData(thing) }
          : notFound(`No product found for externalId '${externalId}'`),
      ),

      catchError((err) => {
        if (err instanceof InvalidExternalIdError) {
          return of(notFound(err.message));
        }

        if (isRateLimit(err)) {
          this.logger.warn(`fetchProduct was throttled by BGG for externalId '${externalId}'`);

          return of({
            correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
          } satisfies proto.FetchProductResponse);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchProduct failed for externalId '${externalId}': ${message}`);

        return of({
          correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.FetchProductResponse);
      }),
    );
  }

  /**
   * Looks a BoardGameGeek user up by name through `/user`. BGG keys users by
   * name, so an account's external id is its name as BGG writes it, and a
   * lookup by external id asks for that name: the same request, with the
   * same answer, as by username. A request naming neither is
   * INVALID_ARGUMENT. A name BGG doesn't know is NOT_FOUND, and a throttled
   * call is RATE_LIMITED with the wait BGG asked for (#1226).
   */
  findUpstreamAccount(request: proto.FindUpstreamAccountRequest): Observable<proto.FindUpstreamAccountResponse> {
    const key = upstreamAccountKeyOf(request);

    if (key === undefined) {
      return invalidUpstreamAccountKey();
    }

    const name = 'username' in key ? key.username : key.externalId;

    return this.caller.call(findUserRequest(name)).pipe(
      map((user): proto.FindUpstreamAccountResponse => {
        this.logger.info(`findUpstreamAccount ${user ? 'found' : 'found no'} user`);

        return user
          ? {
              correlationId: request.correlationId,
              status: proto.ResultStatus.RESULT_STATUS_RESULT,
              account: toUpstreamAccount(user),
            }
          : { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND };
      }),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn('findUpstreamAccount was throttled by BGG');

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
          } satisfies proto.FindUpstreamAccountResponse);
        }

        // The username stays out of the log: it names a person. The answer
        // keeps the message, which the api doesn't log either.
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`findUpstreamAccount failed: ${failureKind(err)}`);

        return of({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.FindUpstreamAccountResponse);
      }),
    );
  }

  /** One game, from `/thing`, or from `/family` when its id is an RPG line's (#1575). */
  fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    return defer(() => this.gameData(parseBggGameId(request.externalId))).pipe(
      tap((gameData) =>
        this.logger.info(
          `fetchGame ${gameData ? 'resolved' : 'returned no result for'} externalId '${request.externalId}'`,
        ),
      ),

      map((gameData): proto.FetchGameResponse => {
        if (!gameData) {
          return {
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
            message: `No game found for externalId '${request.externalId}'`,
          };
        }

        this.logger.debug(
          `fetchGame mapped BGG's answer to GameData: ${gameData.title} (externalId: ${gameData.externalId}, releases: ${gameData.releases.length})`,
        );

        return {
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: gameData,
        };
      }),

      catchError((err) => {
        // No game can have an ID that doesn't parse: a miss, not a failed call (#970).
        if (err instanceof InvalidExternalIdError) {
          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
            message: err.message,
          } satisfies proto.FetchGameResponse);
        }

        if (isRateLimit(err)) {
          this.logger.warn(`fetchGame was throttled by BGG for externalId '${request.externalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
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

  /** The game an id names, or undefined when BGG has none by it. */
  private gameData(id: BggFamilyId | BggThingId): Observable<proto.GameData | undefined> {
    if (isBggId('family', id)) {
      return this.caller.call(fetchRpgLinesRequest([id])).pipe(map(([line]) => line && rpgLineToGameData(line)));
    }

    return this.caller
      .call(fetchThingRequest(id, { stats: 1, versions: 1, types: FETCH_GAME_TYPES }))
      .pipe(map((thing) => thing && thingToGameData(thing)));
  }

  /**
   * Streams the expansions of a base game as RESULT frames followed by
   * SOURCE_DONE.
   *
   * Composition shape:
   *   1. One `caller.call` for the base thing — its own retry boundary.
   *   2. Outbound expansion ids are split into batches of size
   *      MAX_THINGS_PER_BATCH.
   *   3. Each batch flows through its own `caller.call` — also its own
   *      retry boundary, so a 429 on batch 3 of 5 retries only batch 3
   *      rather than re-running the entire fetch.
   *
   * If the base thing is missing or has no outbound expansion links,
   * only SOURCE_DONE is emitted (no error). If any single batch fails
   * after its retry is exhausted, the whole stream fails with an ERROR
   * frame, or a RATE_LIMITED one for a 429 (#1770) — partial-success is
   * not modeled at this layer.
   *
   * BGG lists no expansions of an RPG line, so one answers SOURCE_DONE alone,
   * without asking BGG (#1575).
   */
  fetchExpansions(request: proto.FetchExpansionsRequest): Observable<proto.GatewaySearchResult> {
    return defer(() => {
      const baseId = parseBggGameId(request.baseExternalId);

      if (isBggId('family', baseId)) {
        return EMPTY;
      }

      return this.caller
        .call(
          fetchThingRequest(baseId, {
            types: FETCH_GAME_TYPES,
            versions: 0,
          }),
        )
        .pipe(mergeMap((base) => this.streamExpansionsFromBase(base, request.baseExternalId)));
    }).pipe(
      map(
        (thing) =>
          ({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RESULT,
            game: thingToGameSearchData(thing),
          }) satisfies proto.GatewaySearchResult,
      ),

      endWith<proto.GatewaySearchResult>({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      }),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn(`fetchExpansions was throttled by BGG for baseExternalId '${request.baseExternalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
          } satisfies proto.GatewaySearchResult);
        }

        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`fetchExpansions failed for baseExternalId '${request.baseExternalId}': ${message}`);

        return of({
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message,
        } satisfies proto.GatewaySearchResult);
      }),
    );
  }

  /**
   * Streams one page of a family's games as RESULT frames, then SOURCE_DONE
   * with the family's member count as `total` (#1450).
   *
   * BGG answers a family with all its members at once, so the driver reads
   * `/family` once and pages the member ids itself: sorted ascending as
   * numbers, so the pages neither overlap nor skip a game, then `limit` of
   * them from `offset`, fetched a batch of MAX_THINGS_PER_BATCH at a time.
   * `total` counts every member BGG lists. BGG types a member's link
   * `boardgamefamily` whatever the thing is, so the driver can't tell a game
   * from an accessory before it asks for the page: the page can come back with
   * fewer games than `limit` while `total` is unchanged, so only
   * `offset + limit >= total` ends the list.
   *
   * A family that isn't a series or a universe, such as a Theme, answers one
   * ERROR frame and is never listed (#1395). One BGG has none of answers
   * SOURCE_DONE with a `total` of 0, and an offset past the end answers
   * SOURCE_DONE with the `total` and asks for no game. The page is sent whole
   * or not at all: a batch that fails answers its error alone.
   */
  fetchFamilyGames(request: proto.FetchFamilyGamesRequest): Observable<proto.GatewaySearchResult> {
    // Deferred, as fetchExpansions is: a malformed family external ID answers an ERROR frame (#1067).
    return defer(() => {
      const familyId = parseBggId('family', request.familyExternalId);

      return this.caller
        .call(fetchFamilyRequest(familyId))
        .pipe(mergeMap((family) => this.familyPageFrames(request, familyId, family)));
    }).pipe(
      mergeMap((frames) => from(frames)),

      catchError((err) => {
        if (isRateLimit(err)) {
          this.logger.warn(`fetchFamilyGames was throttled by BGG for familyExternalId '${request.familyExternalId}'`);

          return of({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
            retryAfterMs: err.retryAfterMs ?? this.rateLimitRetryMs,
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
   * The frames of one family page, given the family BGG answered. A page asks
   * BGG for its games a batch at a time, each its own retry boundary, and
   * answers once every batch has: a page is whole or it isn't sent (#1450).
   */
  private familyPageFrames(
    request: proto.FetchFamilyGamesRequest,
    familyId: BggFamilyId,
    family: BggFamily | undefined,
  ): Observable<proto.GatewaySearchResult[]> {
    const done = (total: number): proto.GatewaySearchResult => ({
      correlationId: request.correlationId,
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      total,
    });

    if (!family) {
      this.logger.info(`fetchFamilyGames found no family for familyExternalId '${request.familyExternalId}'`);
      return of([done(0)]);
    }

    // The prefix decides: only a series or a universe is listed (#1395).
    if (!toFamilyData({ externalId: family.id, name: decodeText(family.name) })) {
      this.logger.info(`fetchFamilyGames refused family ${bggNumberOf(familyId)}, which is no series or universe`);

      return of([
        {
          correlationId: request.correlationId,
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message: `family ${bggNumberOf(familyId)} is not a series or universe`,
        },
      ]);
    }

    const memberIds = [...new Set(family.memberIds)].sort((a, b) => bggNumberOf(a) - bggNumberOf(b));
    const offset = Math.max(0, request.offset);
    const pageIds = memberIds.slice(offset, offset + Math.max(0, request.limit));

    this.logger.info(
      `fetchFamilyGames found ${memberIds.length} members for familyExternalId '${request.familyExternalId}', sending ${pageIds.length}`,
    );

    if (pageIds.length === 0) {
      return of([done(memberIds.length)]);
    }

    const position = new Map(pageIds.map((id, index) => [id, index]));

    return from(chunk(pageIds, MAX_THINGS_PER_BATCH)).pipe(
      concatMap((batch) =>
        this.caller.call(fetchThingsRequest(batch, { stats: 0, versions: 0, types: FETCH_GAME_TYPES })),
      ),
      toArray(),
      map((batches) => [
        ...batches
          .flat()
          // By member id, whatever order BGG answers a batch in, and nothing the page didn't ask for.
          .filter((thing) => position.has(thing.id))
          .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))
          .map((thing): proto.GatewaySearchResult => ({
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_RESULT,
            game: thingToGameSearchData(thing),
          })),
        done(memberIds.length),
      ]),
    );
  }

  /**
   * Given the base thing, streams each outbound expansion thing one at
   * a time. Expansion ids are batched at MAX_THINGS_PER_BATCH and each
   * batch goes through its own `caller.call` so retries are scoped
   * per-batch.
   *
   * Returns EMPTY (which becomes just a SOURCE_DONE upstream) when:
   *  - the base thing is undefined (id not in BGG),
   *  - the base thing has no outbound expansion links.
   */
  private streamExpansionsFromBase(base: BggThing | undefined, baseExternalIdForLogging: string): Observable<BggThing> {
    if (!base) {
      this.logger.info(`fetchExpansions found no base game for baseExternalId '${baseExternalIdForLogging}'`);
      return EMPTY;
    }

    const expansionIds = getOutboundExpansionIds(base);
    this.logger.info(
      `fetchExpansions found ${expansionIds.length} expansion ids for baseExternalId '${baseExternalIdForLogging}'`,
    );

    if (expansionIds.length === 0) {
      return EMPTY;
    }

    const batches = chunk(expansionIds, MAX_THINGS_PER_BATCH);

    // mergeMap fans the batches out concurrently. Each batch is a
    // separate caller.call() — independent retry boundary.
    return from(batches).pipe(
      mergeMap((batch) =>
        this.caller.call(
          fetchThingsRequest(batch, {
            stats: 0,
            versions: 0,
            types: EXPANSION_BATCH_TYPES,
          }),
        ),
      ),
      mergeMap((things) => from(things)),
    );
  }
}
