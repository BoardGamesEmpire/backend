import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, DatabaseService, PlatformType, ProductKind, ResourceType, SHOWABLE_PRODUCT } from '@bge/database';
import type { DataGatewayLink } from '@bge/game';
import { GameService } from '@bge/game';
import {
  toProtoProductKind,
  toStoredGameType,
  toStoredPlatformType,
  toStoredProductGameRole,
  toStoredProductKind,
} from '@bge/gateway-registry';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { searchLanguageTag, t } from '@bge/i18n';
import { ScopeComposer } from '@bge/permissions';
import * as proto from '@boardgamesempire/proto-gateway';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { defer, forkJoin, from, Observable, of, timer } from 'rxjs';
import { catchError, map, mergeMap, takeUntil, toArray } from 'rxjs/operators';
import { framesByDeadline } from './coordinator-frames';
import type { ProductSearchQueryDto } from './dto/product-search-query.dto';
import type {
  ProductSearchGameLink,
  ProductSearchResponseDto,
  ProductSearchResult,
  ProductSearchSourceDto,
} from './dto/product-search-response.dto';
import type { ProductsForGameQueryDto } from './dto/products-for-game-query.dto';
import { errorKind } from './error-kind';
import { DATA_GATEWAY_DEADLINE_MS, GameSearchService } from './game-search.service';
import type { LocalProductSearchPage, LocalProductSearchScope } from './local-product-search.service';
import { LocalProductSearchService } from './local-product-search.service';
import { rangeOf, resolveGameTypeFilter, toProtoSearchFilter } from './search-filter';

/** What an actor who may not ask the DataGateways is told. */
const FORBIDDEN: I18nPath = 'errors.game_search.products_data_gateways_forbidden';

/**
 * The frames a DataGateway sent in answer to one request for a list: a search
 * asks each DataGateway once, a game's products once for each of its links.
 */
interface LinkFrames {
  frames: proto.SearchProductResult[];
  gatewayId: string;
}

/** What a search of the DataGateways sent, and whether the coordinator failed it. */
interface DataGatewaySearch {
  failed: boolean;
  links: LinkFrames[];
}

/** What the DataGateways sent, merged, before this server's products are looked at. */
interface DataGatewayAnswers {
  /** The DataGateways that failed. Their own text is written for operators, and can name an address. */
  failed: Set<string>;

  rateLimited: Set<string>;

  /** Each DataGateway's products, once per external ID. */
  rows: Map<string, Map<string, proto.ProductSearchData>>;

  /** Only the DataGateways whose every list ended whole. */
  sources: Map<string, ProductSearchSourceDto>;

  unavailable: Set<string>;
}

/**
 * Product search (#1574), over REST: the products on this server and at the DataGateways,
 * and a game's products at its DataGateways. The coordinator filters what the
 * DataGateways send and knows no actor, so what is already on this server
 * is decided here.
 *
 * Refusals are synchronous, as game search's are, so none comes back as "no
 * products found".
 */
@Injectable()
export class ProductSearchService {
  private readonly logger = new Logger(ProductSearchService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly coordinator: GatewayCoordinatorClientService,
    private readonly scopeComposer: ScopeComposer,
    private readonly gameSearch: GameSearchService,
    private readonly gameService: GameService,
    private readonly localSearch: LocalProductSearchService,
  ) {}

  search(dto: ProductSearchQueryDto): Observable<ProductSearchResponseDto> {
    if (dto.includeExternal !== false) {
      this.gameSearch.assertMayAskDataGateways(FORBIDDEN);
    }

    // Checked even when the DataGateways aren't asked, so a bad one is refused
    // either way (#39).
    const requestedLanguage = searchLanguageTag(dto.searchLanguage);
    const correlationId = crypto.randomUUID();

    const local$ = dto.includeLocal !== false ? this.searchLocal(dto, this.localSearch.scope()) : of(undefined);
    const external$ =
      dto.includeExternal !== false
        ? this.searchDataGateways(correlationId, dto, requestedLanguage)
        : of<DataGatewaySearch>({ failed: false, links: [] });

    return forkJoin({ local: local$, external: external$ }).pipe(
      mergeMap(({ local, external }) =>
        this.answer(correlationId, external.links, local ?? undefined, {
          ...(local === null && { local: { message: t('errors.game_search.local_failed') } }),
          ...(external.failed && { coordinator: { message: t('errors.game_search.external_failed') } }),
        }),
      ),
      map((response) => ({ ...response, filter: resolveGameTypeFilter(dto) })),
    );
  }

  /**
   * The products that link to a game, at its DataGateways (#1574). The game is
   * named as an expansions request names one: by a DataGateway and its external
   * ID there, or by its ID on this server, which stands for each of its links.
   * A game with none answers an empty result. Reading the game's links answers
   * 404 or 403 as `GET /games/:id` does.
   */
  forGame(dto: ProductsForGameQueryDto): Observable<ProductSearchResponseDto> {
    this.gameSearch.assertMayAskDataGateways(FORBIDDEN);

    const requestedLanguage = searchLanguageTag(dto.searchLanguage);
    const targets$ = this.gameTargets(dto);
    const correlationId = crypto.randomUUID();

    return targets$.pipe(
      mergeMap((targets) =>
        targets.length === 0
          ? of<LinkFrames[]>([])
          : this.fetchGameProducts(correlationId, targets, dto, requestedLanguage),
      ),
      mergeMap((links) => this.answer(correlationId, links)),
    );
  }

  /**
   * The DataGateway links a game's products are asked at: the one the request
   * names, or each of the game's. Throws a 400, synchronously, unless the game
   * is named exactly one way. A field sent as JSON null counts as left out.
   */
  private gameTargets({ gatewayId, externalId, gameId }: ProductsForGameQueryDto): Observable<DataGatewayLink[]> {
    if (gameId != null && gatewayId == null && externalId == null) {
      return defer(() => this.gameService.readDataGatewayLinks(gameId));
    }

    if (gatewayId != null && externalId != null && gameId == null) {
      return of([{ gatewayId, externalId }]);
    }

    throw new BadRequestException(t('errors.game_search.products_for_game_target_exactly_one'));
  }

  /** This server's page, or null when it couldn't be read. */
  private searchLocal(
    dto: ProductSearchQueryDto,
    scope: LocalProductSearchScope,
  ): Observable<LocalProductSearchPage | null> {
    return this.localSearch.search(dto, scope).pipe(
      catchError((err) => {
        this.logger.error(`Local product search failed: ${errorKind(err)}`);
        return of(null);
      }),
    );
  }

  /**
   * One search of every DataGateway asked, stopped at the deadline. A call that
   * fails keeps what it sent: a DataGateway with no final frame is then listed
   * as unavailable, as one still sending at the deadline is.
   */
  private searchDataGateways(
    correlationId: string,
    dto: ProductSearchQueryDto,
    requestedLanguage: string | undefined,
  ): Observable<DataGatewaySearch> {
    const call$ = defer(() => this.gameSearch.languageToAskIn(requestedLanguage)).pipe(
      mergeMap((searchLanguage) =>
        this.coordinator.searchProducts({
          correlationId,
          query: dto.query,
          gatewayIds: dto.gatewayIds ?? [],
          productKinds: toSentKinds(dto.productKinds),
          searchLanguage,
          // Both sent resolved: the coordinator refuses a limit left out.
          limit: dto.pageSize,
          offset: dto.offset,
          filter: toProtoSearchFilter(dto),
        }),
      ),
    );

    return framesByDeadline(call$, DATA_GATEWAY_DEADLINE_MS, (err) =>
      this.logger.error(`Product search at the DataGateways failed: ${errorKind(err)}`),
    ).pipe(map(({ failed, frames }) => ({ failed, links: this.framesByDataGateway(frames, dto.gatewayIds ?? []) })));
  }

  /**
   * A search's frames, by the DataGateway that sent them. Each DataGateway the
   * request names has an entry even when it sent none, so it is listed as
   * unavailable rather than read as having found nothing. With none named,
   * only the coordinator knows which were asked.
   */
  private framesByDataGateway(frames: proto.SearchProductResult[], named: readonly string[]): LinkFrames[] {
    const links = new Map<string, proto.SearchProductResult[]>(
      named.filter((id) => id.trim() !== '').map((id) => [id, []]),
    );

    for (const frame of frames) {
      // A request the coordinator refused names no DataGateway.
      if (!frame.gatewayId) {
        this.logger.warn(`The coordinator refused a product search: ${frame.status}`);
        continue;
      }

      const sent = links.get(frame.gatewayId);
      if (sent) {
        sent.push(frame);
      } else {
        links.set(frame.gatewayId, [frame]);
      }
    }

    return [...links].map(([gatewayId, sent]) => ({ gatewayId, frames: sent }));
  }

  /**
   * Asks the coordinator once for each link, all within one deadline. Only
   * publish year and kinds narrow a game's products, never a game type list:
   * the default one would hide an RPG line's books. A link whose call fails
   * answers its DataGateway as unavailable, so the others' rows still arrive.
   */
  private fetchGameProducts(
    correlationId: string,
    targets: DataGatewayLink[],
    dto: ProductsForGameQueryDto,
    requestedLanguage: string | undefined,
  ): Observable<LinkFrames[]> {
    return defer(() => {
      // Read once, so every link is asked in one language (#39).
      const language = this.gameSearch.languageToAskIn(requestedLanguage);
      const publishYear = rangeOf(dto.publishYearMin, dto.publishYearMax, dto.publishYearIncludeUnknown);
      const filter = publishYear && {
        platformTypes: [],
        contentTypes: [],
        gameTypes: [],
        excludedGameTypes: [],
        publishYear,
      };

      return forkJoin(
        targets.map(({ gatewayId, externalId }) =>
          from(language).pipe(
            mergeMap((searchLanguage) =>
              this.coordinator.fetchProductsForGame({
                correlationId,
                gatewayId,
                gameExternalId: externalId,
                searchLanguage,
                limit: dto.pageSize,
                offset: dto.offset,
                productKinds: toSentKinds(dto.productKinds),
                filter,
              }),
            ),
            catchError((err) => {
              this.logger.error(`Products of a game failed for DataGateway ${gatewayId}: ${errorKind(err)}`);
              return of<proto.SearchProductResult>({
                correlationId,
                gatewayId,
                status: proto.ResultStatus.RESULT_STATUS_UNAVAILABLE,
              });
            }),
            takeUntil(timer(DATA_GATEWAY_DEADLINE_MS)),
            toArray(),
            map((frames): LinkFrames => ({ gatewayId, frames })),
          ),
        ),
      );
    });
  }

  private async answer(
    correlationId: string,
    links: LinkFrames[],
    local?: LocalProductSearchPage,
    failures: Record<string, { message: I18nMessage }> = {},
  ): Promise<ProductSearchResponseDto> {
    const { rows, sources, failed, rateLimited, unavailable } = this.mergeLinks(links);
    const onServer = await this.productsOnServer(rows);

    const errors: Record<string, { message: I18nMessage }> = {
      ...failures,
      ...(onServer === null && { local: { message: t('errors.game_search.local_failed') } }),
    };
    for (const gatewayId of failed) {
      errors[gatewayId] = { message: t('errors.game_search.source_error') };
    }

    const resultsBySource: Record<string, ProductSearchResult[]> = {};
    if (local && local.products.length > 0) {
      resultsBySource['local'] = local.products;
    }

    for (const [gatewayId, products] of rows) {
      if (products.size > 0) {
        resultsBySource[gatewayId] = [...products.values()].map((product) =>
          toResult(product, onServer?.get(gatewayId)?.get(product.externalId)),
        );
      }
    }

    return {
      correlationId,
      resultsBySource,
      sources: { ...(local && { local: { hasMore: local.hasMore } }), ...Object.fromEntries(sources) },
      ...(Object.keys(errors).length > 0 && { errors }),
      ...(rateLimited.size > 0 && { rateLimitedSources: [...rateLimited] }),
      ...(unavailable.size > 0 && { unavailableSources: [...unavailable] }),
    };
  }

  /**
   * The links' frames as each DataGateway's answer. A list is whole when it
   * ends with SOURCE_DONE and no status: a DataGateway that was rate limited,
   * failed or was unavailable sends that status, even when SOURCE_DONE follows
   * it, and one with no final frame is unavailable. `sources` names a
   * DataGateway only when every list it was asked for is whole. Its `total` is
   * left out when it answered more than one, since one list's count says
   * nothing of the two together.
   */
  private mergeLinks(links: LinkFrames[]): DataGatewayAnswers {
    const rows: DataGatewayAnswers['rows'] = new Map();
    const failed = new Set<string>();
    const rateLimited = new Set<string>();
    const unavailable = new Set<string>();

    // Each DataGateway's whole lists' SOURCE_DONE frames, or null once one wasn't whole.
    const ends = new Map<string, proto.SearchProductResult[] | null>();

    for (const { gatewayId, frames } of links) {
      const products = rows.get(gatewayId) ?? new Map<string, proto.ProductSearchData>();
      rows.set(gatewayId, products);

      let done: proto.SearchProductResult | undefined;
      let partial = false;

      for (const frame of frames) {
        switch (frame.status) {
          case proto.ResultStatus.RESULT_STATUS_RESULT: {
            const { product } = frame;
            if (product && !products.has(product.externalId)) {
              products.set(product.externalId, product);
            }

            break;
          }

          case proto.ResultStatus.RESULT_STATUS_SOURCE_DONE: {
            done = frame;
            break;
          }

          case proto.ResultStatus.RESULT_STATUS_RATE_LIMITED: {
            rateLimited.add(gatewayId);
            partial = true;
            break;
          }

          case proto.ResultStatus.RESULT_STATUS_UNAVAILABLE: {
            unavailable.add(gatewayId);
            partial = true;
            break;
          }

          case proto.ResultStatus.RESULT_STATUS_ERROR: {
            failed.add(gatewayId);
            partial = true;
            break;
          }
        }
      }

      if (!done && !partial) {
        this.logger.warn(`DataGateway ${gatewayId} sent no final frame for a product list`);
        unavailable.add(gatewayId);
      }

      const earlier = ends.get(gatewayId);
      ends.set(gatewayId, !done || partial || earlier === null ? null : [...(earlier ?? []), done]);
    }

    const sources: DataGatewayAnswers['sources'] = new Map();
    for (const [gatewayId, whole] of ends) {
      if (!whole) {
        continue;
      }

      const total = whole.length === 1 ? whole[0]?.total : undefined;
      sources.set(gatewayId, {
        // Only false says the list has ended.
        hasMore: whole.some(({ hasMore }) => hasMore !== false),
        ...(typeof total === 'number' && { total }),
      });
    }

    return { rows, sources, failed, rateLimited, unavailable };
  }

  /**
   * Which of the DataGateways' rows are products on this server the actor
   * may see, by DataGateway, then external ID (#1574). The products are one
   * top-level read, never a relation of the sources: a deny-all in a relation
   * filter is dropped, and would mark every product (`docs/agents/gotchas.md`).
   * Null when a read fails, so the rows are still sent, unmarked. A scope that
   * can't be built isn't a failed read, and still refuses the request.
   */
  private async productsOnServer(rows: DataGatewayAnswers['rows']): Promise<Map<string, Map<string, string>> | null> {
    const onServer = new Map<string, Map<string, string>>();
    const pairs = [...rows]
      .filter(([, products]) => products.size > 0)
      .map(([gatewayId, products]) => ({ gatewayId, externalId: { in: [...products.keys()] } }));
    if (pairs.length === 0) {
      return onServer;
    }

    const sources = await this.readToMark(
      this.db.productSource.findMany({
        where: { OR: pairs },
        select: { gatewayId: true, externalId: true, productId: true },
      }),
    );
    if (sources === null) {
      return null;
    }

    if (sources.length === 0) {
      return onServer;
    }

    const readable = await this.readToMark(
      this.db.product.findMany({
        where: this.scopeComposer.compose(ResourceType.Product, Action.read, {
          id: { in: [...new Set(sources.map(({ productId }) => productId))] },
          ...SHOWABLE_PRODUCT,
        }),
        select: { id: true },
      }),
    );
    if (readable === null) {
      return null;
    }

    const shown = new Set(readable.map(({ id }) => id));

    for (const { gatewayId, externalId, productId } of sources) {
      if (shown.has(productId)) {
        const products = onServer.get(gatewayId) ?? new Map<string, string>();
        onServer.set(gatewayId, products.set(externalId, productId));
      }
    }

    return onServer;
  }

  /** What a read for {@link productsOnServer} answers, or null when it fails. */
  private async readToMark<T>(read: PromiseLike<T>): Promise<T | null> {
    try {
      return await read;
    } catch (err) {
      this.logger.error(`Marking the products on this server failed: ${errorKind(err)}`);
      return null;
    }
  }
}

/** A search's product kinds as the coordinator is sent them. One with no proto equivalent is unspecified. */
function toSentKinds(kinds: readonly ProductKind[] | undefined): proto.ProductKind[] {
  return (kinds ?? []).map((kind) => toProtoProductKind(kind) ?? proto.ProductKind.PRODUCT_KIND_UNSPECIFIED);
}

/**
 * A DataGateway's product as a search result, its kinds and roles in the
 * server's terms. A kind the server doesn't store reads as Other, and a link
 * whose role it doesn't know is left out (#1574).
 */
function toResult(product: proto.ProductSearchData, productId: string | undefined): ProductSearchResult {
  const { platform } = product;
  const games = (product.gameLinks ?? []).flatMap((link): ProductSearchGameLink[] => {
    const role = toStoredProductGameRole(link.role);

    return role === undefined
      ? []
      : [{ externalId: link.gameExternalId, ...(link.gameTitle && { title: link.gameTitle }), role }];
  });

  return {
    entity: 'product',
    externalId: product.externalId,
    title: product.title,
    ...(product.subtitle && { subtitle: product.subtitle }),
    kind: toStoredProductKind(product.kind) ?? ProductKind.Other,
    gameType: toStoredGameType(product.gameType) ?? null,
    ...(platform && {
      platform: {
        externalId: platform.externalId,
        name: platform.name,
        ...(platform.abbreviation && { abbreviation: platform.abbreviation }),
        platformType: toStoredPlatformType(platform.platformType) ?? PlatformType.Other,
      },
    }),
    ...(typeof product.yearPublished === 'number' && { yearPublished: product.yearPublished }),
    ...(product.thumbnailUrl && { thumbnailUrl: product.thumbnailUrl }),
    ...(product.sourceUrl && { sourceUrl: product.sourceUrl }),
    ...(typeof product.averageRating === 'number' && { averageRating: product.averageRating }),
    ...(product.summary && { summary: product.summary }),
    inSystem: productId !== undefined,
    ...(productId !== undefined && { productId }),
    games,
  };
}
