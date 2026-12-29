import { convertToMarkdown } from '@bge/content-format';
import type { ContentFormat, SearchFilterAxis } from '@bge/database';
import { DataGatewayCapability } from '@bge/database';
import type { SearchResolution, SearchRoute } from '@bge/gateway-registry';
import { GatewayRegistryService } from '@bge/gateway-registry';
import type { SearchLanguageFormats } from '@bge/language';
import { SearchLanguageService } from '@bge/language';
import { DEFAULT_MAX_PAGE_SIZE } from '@bge/shared';
import * as proto from '@boardgamesempire/proto-gateway';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { defer, from, Observable, of } from 'rxjs';
import { catchError, concatMap, mergeMap } from 'rxjs/operators';
import { hashedKeyPart } from './cache-key';
import {
  failureKind,
  gatewayIdsError,
  namedGatewayIds,
  pagingError,
  unavailableMessage,
  unfinishedMessage,
  withFinalFrame,
} from './gateway-answers';
import type { ResultFilter } from './search-filter';
import { filterFor, matchesProductFilter, productFilterOf, toResultFilter } from './search-filter';

/** 5 minutes, in the milliseconds cache-manager reads. */
const PRODUCT_LIST_CACHE_TTL = 5 * 60 * 1000;

/**
 * A product list as the cache holds it: every product the DataGateway sent,
 * before the server filtered any, and the list's total when it sent one.
 */
interface CachedProductList {
  products: proto.ProductSearchData[];
  total?: number;
}

/** One DataGateway's page of a list, as the server judges what comes back. */
interface ProductPage {
  correlationId: string;
  gatewayId: string;
  kinds: readonly proto.ProductKind[];
  limit: number;
  offset: number;
  resultFilter: ResultFilter;
}

/** What of a DataGateway's resolution or route puts a request in its own terms. */
interface DataGatewayTerms {
  filterableAxes: readonly SearchFilterAxis[];
  languageFormats: SearchLanguageFormats;
}

type ProductListRequest = proto.CoordinatorSearchProductsRequest | proto.CoordinatorFetchProductsForGameRequest;

/**
 * A request as the server reads it: an offset left out is 0, the kinds are
 * each named once, in one order, so two requests that ask alike key one cache
 * entry, and the filter keeps only what applies to products.
 */
const readRequest = <T extends ProductListRequest>(request: T): T => ({
  ...request,
  offset: request.offset ?? 0,
  productKinds: [...new Set(request.productKinds ?? [])].sort(),
  filter: productFilterOf(request.filter),
});

/** A request read by {@link readRequest}, as the page one DataGateway answers it with is judged. */
const productPage = (
  gatewayId: string,
  { correlationId, limit, offset, filter, productKinds }: ProductListRequest,
): ProductPage => ({
  correlationId,
  gatewayId,
  limit,
  offset,
  kinds: productKinds,
  resultFilter: toResultFilter(filter),
});

/**
 * Whether the DataGateway has products past this page: by its total when it
 * sent one, and otherwise by whether it sent any, since a page with none says
 * the list has ended (#1572). `received` counts what it sent, never what the
 * server kept: a page filtered to nothing can still have more. Only false ends
 * a list, so a `partial` one with no total, which the DataGateway couldn't
 * answer in full, has more (#1574).
 */
const hasMore = (
  { limit, offset }: ProductPage,
  received: number,
  total: number | undefined,
  partial = false,
): boolean => (total !== undefined ? offset + limit < total : partial || received > 0);

/**
 * Whether the server lists a product a DataGateway sent: one the search
 * matches, with an external ID. Without one the API can't look it up, and
 * nobody could ask for it again. An empty string sent over gRPC arrives as no
 * field at all.
 */
const isListed = ({ resultFilter, kinds }: ProductPage, product: proto.ProductSearchData): boolean =>
  Boolean(product.externalId) && matchesProductFilter(product, resultFilter, kinds);

const sourceDone = (
  { correlationId, gatewayId }: ProductPage,
  more: boolean,
  total?: number,
): proto.SearchProductResult => ({
  correlationId,
  gatewayId,
  status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
  hasMore: more,
  ...(total !== undefined && { total }),
});

/** A product's RESULT frame, its summary as Markdown, as a game's is (#714). */
const productFrame = (
  { correlationId, gatewayId }: ProductPage,
  product: proto.ProductSearchData,
  contentFormat: ContentFormat | null,
): proto.SearchProductResult => ({
  correlationId,
  gatewayId,
  status: proto.ResultStatus.RESULT_STATUS_RESULT,
  product: { ...product, summary: convertToMarkdown(product.summary, contentFormat) },
});

const statusFrame = (
  gatewayId: string,
  correlationId: string,
  status: proto.ResultStatus,
  message: string | undefined,
  retryAfterMs?: number,
): proto.SearchProductResult => ({
  correlationId,
  gatewayId,
  status,
  message,
  ...(retryAfterMs !== undefined && { retryAfterMs }),
});

/** A filter's part of a cache key, by what the DataGateway is sent. */
const filterKeyParts = (filter: proto.SearchFilter | undefined): (string | number)[] => [
  filter?.platformTypes.join(',') ?? '',
  filter?.gameTypes.join(',') ?? '',
  filter?.excludedGameTypes.join(',') ?? '',
  filter?.publishYear?.min ?? '',
  filter?.publishYear?.max ?? '',
  filter?.publishYear?.includeUnknown ? 'u' : '',
];

/**
 * Fan-out product lists across DataGateway drivers (#1574): a search, and a
 * page of the products that link to a game. It reads as
 * `GatewayGameSearchService` does, with one difference in what it sends: each
 * list's SOURCE_DONE says whether there is more, since the server's filtering
 * can leave a page short or empty. It says nothing of which products are on this
 * server: it has no actor to check a read against, so the API looks that up.
 */
@Injectable()
export class GatewayProductSearchService {
  private readonly logger = new Logger(GatewayProductSearchService.name);
  private readonly searchCachePrefix = 'bge:product-search';
  private readonly gameProductsCachePrefix = 'bge:game-products';

  constructor(
    private readonly registry: GatewayRegistryService,
    private readonly searchLanguages: SearchLanguageService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Searches the named DataGateways, or, when none is named, every one this
   * process has connected that may search products and whose coverage overlaps
   * the filter. A named one whose coverage doesn't overlap it isn't asked, and
   * ends at once.
   */
  searchProducts(request: proto.CoordinatorSearchProductsRequest): Observable<proto.SearchProductResult> {
    // No line here names the search text: an Admin can follow these lines (#876).
    this.logger.debug(`Received product search request for DataGateways [${request.gatewayIds?.join(', ')}]`);

    const search = readRequest(request);
    const rawIds = search.gatewayIds ?? [];
    const refusal = gatewayIdsError(rawIds) ?? pagingError(search, DEFAULT_MAX_PAGE_SIZE);

    if (refusal !== undefined) {
      this.logger.warn(`Refused a product search request: ${refusal}`);

      return of(statusFrame('', search.correlationId, proto.ResultStatus.RESULT_STATUS_ERROR, refusal));
    }

    // By the raw list, so one naming only blank ids searches nothing rather
    // than everything.
    const targetIds$ =
      rawIds.length > 0
        ? of(namedGatewayIds(rawIds))
        : defer(() =>
            from(this.registry.routableGatewayIds(DataGatewayCapability.SearchProducts, toResultFilter(search.filter))),
          );

    return targetIds$.pipe(
      mergeMap((ids) => from(ids)),
      mergeMap((gatewayId) => this.searchGateway(productPage(gatewayId, search), search)),
    );
  }

  /**
   * Asks one DataGateway for a page of the products that link to a game, by
   * the game's external ID there, or answers from the cache with the page it
   * gave within the last 5 minutes. It's resolved before the cache is read, so
   * one that may no longer list them answers UNAVAILABLE, never the cached
   * rows.
   */
  fetchProductsForGame(request: proto.CoordinatorFetchProductsForGameRequest): Observable<proto.SearchProductResult> {
    const fetch = readRequest(request);
    const { gatewayId, correlationId } = fetch;
    const refusal = pagingError(fetch, DEFAULT_MAX_PAGE_SIZE);

    if (refusal !== undefined) {
      this.logger.warn(`Refused a request for a game’s products at DataGateway ${gatewayId}: ${refusal}`);

      return of(statusFrame(gatewayId, correlationId, proto.ResultStatus.RESULT_STATUS_ERROR, refusal));
    }

    const page = productPage(gatewayId, fetch);

    return defer(() =>
      from(this.registry.resolveWithFormats(gatewayId, DataGatewayCapability.FetchProductsForGame)),
    ).pipe(
      mergeMap(({ driver, contentFormat, filterableAxes, languageFormats }) =>
        from(this.gameProductsRequest(gatewayId, fetch, { filterableAxes, languageFormats })).pipe(
          mergeMap((gatewayRequest) =>
            this.fromCacheOr(page, this.gameProductsKey(gatewayId, gatewayRequest), contentFormat, (cacheKey) =>
              this.relay(page, cacheKey, contentFormat, () => driver.fetchProductsForGame(gatewayRequest)),
            ),
          ),
          catchError((err) => this.failed(page, err)),
        ),
      ),
      // Resolve/lazy-connect failure, or a refusal to route.
      catchError((err) => this.unavailable(page, err)),
    );
  }

  private searchGateway(
    page: ProductPage,
    request: proto.CoordinatorSearchProductsRequest,
  ): Observable<proto.SearchProductResult> {
    const { gatewayId } = page;

    return defer(() =>
      from(this.registry.searchRoute(gatewayId, page.resultFilter, DataGatewayCapability.SearchProducts)),
    ).pipe(
      // A route that can't be read leaves the search to the live path, which
      // reads the row again.
      catchError((err) => {
        this.logger.warn(
          `Product search route read failed for DataGateway ${gatewayId}; falling through to live fetch: ${
            err instanceof Error ? err.message : err
          }`,
        );
        return of<SearchRoute>({ routable: false });
      }),
      mergeMap((route) => {
        // One that may not search now gets the live path, never its cache.
        if (!route.routable) {
          return this.searchUnrouted(page, request);
        }

        if (!route.covers) {
          return of(sourceDone(page, false));
        }

        return from(this.searchRequest(gatewayId, request, route)).pipe(
          mergeMap((gatewayRequest) =>
            this.fromCacheOr(page, this.searchKey(gatewayId, gatewayRequest), route.contentFormat, (cacheKey) =>
              // Connected only once the cache has missed.
              defer(route.driver).pipe(
                mergeMap((driver) =>
                  this.relay(page, cacheKey, route.contentFormat, () => driver.searchProducts(gatewayRequest)),
                ),
                catchError((err) => this.unavailable(page, err)),
              ),
            ),
          ),
        );
      }),
      catchError((err) => this.failed(page, err)),
    );
  }

  /**
   * A search whose route said nothing: the gateway registry refuses the
   * DataGateway, saying why, or connects and interviews one never interviewed,
   * whose coverage it then reads.
   */
  private searchUnrouted(
    page: ProductPage,
    request: proto.CoordinatorSearchProductsRequest,
  ): Observable<proto.SearchProductResult> {
    const { gatewayId } = page;

    return defer(() =>
      from(this.registry.resolveSearch(gatewayId, page.resultFilter, DataGatewayCapability.SearchProducts)),
    ).pipe(
      mergeMap((resolved: SearchResolution | null) => {
        if (!resolved) {
          return of(sourceDone(page, false));
        }

        return from(this.searchRequest(gatewayId, request, resolved)).pipe(
          mergeMap((gatewayRequest) =>
            this.relay(page, this.searchKey(gatewayId, gatewayRequest), resolved.contentFormat, () =>
              resolved.driver.searchProducts(gatewayRequest),
            ),
          ),
        );
      }),
      catchError((err) => this.unavailable(page, err)),
    );
  }

  /**
   * The cached page when there is one, filtered again, since a filter on an
   * axis the DataGateway doesn't declare shares the entry; and otherwise
   * whatever `live` answers. A read that fails counts as a miss.
   */
  private fromCacheOr(
    page: ProductPage,
    cacheKey: string,
    contentFormat: ContentFormat | null,
    live: (cacheKey: string) => Observable<proto.SearchProductResult>,
  ): Observable<proto.SearchProductResult> {
    return defer(() => from(this.cache.get<CachedProductList>(cacheKey))).pipe(
      catchError((err) => {
        this.logger.warn(
          `Product list cache read failed for DataGateway ${page.gatewayId}; falling through to live fetch: ${
            err instanceof Error ? err.message : err
          }`,
        );
        return of(undefined);
      }),
      mergeMap((cached) => {
        if (cached === undefined) {
          return live(cacheKey);
        }

        const { products, total } = cached;

        return from([
          ...products
            .filter((product) => isListed(page, product))
            .map((product) => productFrame(page, product, contentFormat)),
          sourceDone(page, hasMore(page, products.length, total), total),
        ]);
      }),
    );
  }

  /**
   * Sends the DataGateway its request and maps its stream: each product it
   * sends is kept for the cache and relayed if the search matches it, a status
   * frame is relayed and marks the list partial, and SOURCE_DONE caches a list
   * that had none. A stream that errors partway ends with an ERROR frame, and
   * one that just stops with an UNAVAILABLE one.
   */
  private relay(
    page: ProductPage,
    cacheKey: string,
    contentFormat: ContentFormat | null,
    send: () => Observable<proto.GatewayProductResult>,
  ): Observable<proto.SearchProductResult> {
    const { gatewayId, correlationId } = page;

    return defer(() => {
      const received: proto.ProductSearchData[] = [];
      let partial = false;

      return send().pipe(
        concatMap((result): proto.SearchProductResult[] => {
          switch (result.status) {
            case proto.ResultStatus.RESULT_STATUS_RESULT: {
              const { product } = result;
              if (!product) {
                this.logger.warn(`Received RESULT status from DataGateway ${gatewayId} without product data`);
                return [];
              }

              received.push(product);

              if (!product.externalId) {
                this.logger.warn(`DataGateway ${gatewayId} sent a product with no external ID, which was left out`);
              }

              return isListed(page, product) ? [productFrame(page, product, contentFormat)] : [];
            }

            case proto.ResultStatus.RESULT_STATUS_SOURCE_DONE: {
              // Tested by type, since a total of 0 is an answer.
              const total = typeof result.total === 'number' ? result.total : undefined;

              if (!partial) {
                this.cacheList(page, cacheKey, { products: received, ...(total !== undefined && { total }) });
              }

              return [sourceDone(page, hasMore(page, received.length, total, partial), total)];
            }

            case proto.ResultStatus.RESULT_STATUS_RATE_LIMITED:
            case proto.ResultStatus.RESULT_STATUS_UNAVAILABLE:
            case proto.ResultStatus.RESULT_STATUS_ERROR: {
              partial = true;
              // Never its message, which can quote the search text (#876).
              const level = result.status === proto.ResultStatus.RESULT_STATUS_ERROR ? 'error' : 'warn';
              this.logger[level](`DataGateway ${gatewayId} answered a product list with ${result.status}`);

              return [statusFrame(gatewayId, correlationId, result.status, result.message, result.retryAfterMs)];
            }

            default: {
              partial = true;
              this.logger.warn(`Received unknown status ${result.status} from DataGateway ${gatewayId}`);

              return [
                statusFrame(
                  gatewayId,
                  correlationId,
                  proto.ResultStatus.RESULT_STATUS_ERROR,
                  `Unknown status ${result.status}`,
                ),
              ];
            }
          }
        }),
        withFinalFrame(() => {
          this.logger.warn(`DataGateway ${gatewayId} ended its answer with no final frame`);

          return statusFrame(
            gatewayId,
            correlationId,
            proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
            unfinishedMessage(gatewayId),
          );
        }),
      );
    }).pipe(catchError((err) => this.failed(page, err)));
  }

  /**
   * Writes a list to the cache, unless its page is past the list's end: at or
   * past the total, or empty when the DataGateway sent none. A first page
   * never is, so an empty list is cached too. That keeps a sweep of offsets
   * from filling the cache with empty pages. A failed write is only logged.
   */
  private cacheList({ gatewayId, offset }: ProductPage, cacheKey: string, list: CachedProductList): void {
    const pastTheEnd = list.total === undefined ? list.products.length === 0 : offset >= list.total;
    if (offset > 0 && pastTheEnd) {
      return;
    }

    void this.cache
      .set(cacheKey, list, PRODUCT_LIST_CACHE_TTL)
      .catch((err) =>
        this.logger.warn(
          `Product list cache write failed for DataGateway ${gatewayId}: ${err instanceof Error ? err.message : err}`,
        ),
      );
  }

  /**
   * The ERROR frame of a DataGateway that failed once it was asked. The frame
   * carries the failure's message, which the API sends no client, and the log
   * only its kind (#876).
   */
  private failed({ gatewayId, correlationId }: ProductPage, err: unknown): Observable<proto.SearchProductResult> {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`Product list failed for DataGateway ${gatewayId}: ${failureKind(err)}`);

    return of(statusFrame(gatewayId, correlationId, proto.ResultStatus.RESULT_STATUS_ERROR, message));
  }

  /** The UNAVAILABLE frame of a DataGateway that couldn't be asked. */
  private unavailable({ gatewayId, correlationId }: ProductPage, err: unknown): Observable<proto.SearchProductResult> {
    this.logger.warn(`DataGateway ${gatewayId} unavailable: ${failureKind(err)}`);

    return of(
      statusFrame(
        gatewayId,
        correlationId,
        proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
        unavailableMessage(gatewayId, err),
      ),
    );
  }

  /**
   * What a DataGateway is asked of a search: its filter cut to the axes the
   * DataGateway declared, and its language in a code it accepts (#39). The
   * kinds are always sent, since every DataGateway honors them.
   */
  private async searchRequest(
    gatewayId: string,
    request: proto.CoordinatorSearchProductsRequest,
    { filterableAxes, languageFormats }: DataGatewayTerms,
  ): Promise<proto.SearchProductsRequest> {
    const sentFilter = filterFor(request.filter, filterableAxes);

    return {
      correlationId: request.correlationId,
      query: request.query,
      limit: request.limit,
      offset: request.offset,
      productKinds: request.productKinds,
      searchLanguage: await this.searchLanguages.translate(gatewayId, request.searchLanguage, languageFormats),
      // A user is waiting on screen for the list (#925).
      trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      ...(sentFilter && { filter: sentFilter }),
    };
  }

  /** As {@link searchRequest}, for a game's products. */
  private async gameProductsRequest(
    gatewayId: string,
    request: proto.CoordinatorFetchProductsForGameRequest,
    { filterableAxes, languageFormats }: DataGatewayTerms,
  ): Promise<proto.FetchProductsForGameRequest> {
    const sentFilter = filterFor(request.filter, filterableAxes);

    return {
      correlationId: request.correlationId,
      gameExternalId: request.gameExternalId,
      limit: request.limit,
      offset: request.offset,
      productKinds: request.productKinds,
      searchLanguage: await this.searchLanguages.translate(gatewayId, request.searchLanguage, languageFormats),
      // A user is waiting on screen for the list (#925).
      trafficClass: proto.TrafficClass.TRAFFIC_CLASS_LIVE,
      ...(sentFilter && { filter: sentFilter }),
    };
  }

  /**
   * Keyed by what the DataGateway was asked, the query and language hashed so
   * the key's length doesn't follow theirs (#1969).
   */
  private searchKey(gatewayId: string, request: proto.SearchProductsRequest): string {
    return [
      this.searchCachePrefix,
      gatewayId,
      hashedKeyPart(request.query),
      hashedKeyPart(request.searchLanguage),
      request.limit,
      request.offset,
      ...filterKeyParts(request.filter),
      request.productKinds.join(','),
    ].join(':');
  }

  /** As {@link searchKey}, the game's external ID hashed in the query's place. */
  private gameProductsKey(gatewayId: string, request: proto.FetchProductsForGameRequest): string {
    return [
      this.gameProductsCachePrefix,
      gatewayId,
      hashedKeyPart(request.gameExternalId),
      hashedKeyPart(request.searchLanguage),
      request.limit,
      request.offset,
      ...filterKeyParts(request.filter),
      request.productKinds.join(','),
    ].join(':');
  }
}
