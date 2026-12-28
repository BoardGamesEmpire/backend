import { BGE_VERSION } from '@bge/version';
import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import { fetchEachGame, unsupportedOperation } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import type { Observable } from 'rxjs';
import { from, of } from 'rxjs';
import {
  STUB_CATEGORIES,
  STUB_FAMILY_GAMES,
  STUB_GAMES,
  STUB_LANGUAGES,
  STUB_MECHANICS,
  STUB_PLATFORMS,
  STUB_PRODUCTS,
} from '../fixtures/catalog';

/** The most external IDs one FetchGames call takes (#925). */
const STUB_FETCH_GAMES_MAX_IDS = 50;

/**
 * Whether a publish year falls in a range, both bounds inclusive. A range
 * with no bound narrows nothing, and a game with no year matches only when
 * the range includes unknown ones (#719).
 */
function inYearRange(range: proto.IntRange | undefined, year: number | undefined): boolean {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;

  if (min === undefined && max === undefined) {
    return true;
  }

  if (year === undefined) {
    return range?.includeUnknown === true;
  }

  return (min === undefined || year >= min) && (max === undefined || year <= max);
}

/**
 * Whether a game supports every player count in a range (#869). A bound alone
 * is one count: a minimum of 5 means "supports 5", not "5 or more". A range
 * with no bound narrows nothing, and a game missing either of its counts
 * matches only when the range includes unknown ones.
 */
function supportsPlayerCount(
  range: proto.IntRange | undefined,
  minPlayers: number | undefined,
  maxPlayers: number | undefined,
): boolean {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;

  if (min === undefined && max === undefined) {
    return true;
  }

  if (minPlayers === undefined || maxPlayers === undefined) {
    return range?.includeUnknown === true;
  }

  const lo = min ?? max;
  const hi = max ?? min;

  return (lo === undefined || minPlayers <= lo) && (hi === undefined || hi <= maxPlayers);
}

/** How a search result describes a game: the fields a real gateway fills there. */
function toSearchData(game: proto.GameData): proto.GameSearchData {
  return {
    externalId: game.externalId,
    title: game.title,
    contentType: game.contentType,
    gameType: game.gameType,
    yearPublished: game.yearPublished,
    averageRating: game.averageRating,
    minPlayers: game.minPlayers,
    maxPlayers: game.maxPlayers,
    minPlaytime: game.minPlaytime,
    maxPlaytime: game.maxPlaytime,
    baseGameExternalIds: game.baseGameExternalIds,
    crossReferences: game.crossReferences,
    summary: game.description,
    availablePlatforms: game.platforms,
    availableReleases: game.releases,
  };
}

/** How a product list describes a product: the fields a real gateway fills there. */
function toProductSearchData(product: proto.ProductData): proto.ProductSearchData {
  return {
    externalId: product.externalId,
    title: product.title,
    subtitle: product.subtitle,
    kind: product.kind,
    gameType: product.gameType,
    platform: product.platform,
    yearPublished: product.yearPublished,
    averageRating: product.averageRating,
    summary: product.description,
    gameLinks: product.gameLinks,
    versions: product.versions,
  };
}

/**
 * Answers every RPC from the fixtures in `../fixtures/catalog`, the way the
 * real gateways answer them: results stream one frame per game and end with
 * SOURCE_DONE, and a game it does not know is a NOT_FOUND answer, not a gRPC
 * error (#970).
 */
@Injectable()
export class StubGatewayDriver implements DataGatewayDriver {
  ping(request: proto.GatewayPingRequest): Observable<proto.GatewayPingResponse> {
    return of({
      correlationId: request.correlationId ?? crypto.randomUUID(),
      timestampMs: BigInt(Date.now()),
      gatewayName: 'StubGateway',
      gatewayVersion: BGE_VERSION,
    });
  }

  /**
   * Declares what its fixtures hold: tabletop base games and expansions,
   * tagged in BCP 47. Its search narrows by content type, publish year and
   * player count, so a DataGateway the server sends a filter to runs in the
   * e2e suites. It doesn't declare play time, though its results carry play
   * times, so they also cover a DataGateway a play-time search skips (#869).
   */
  describe(request: proto.DescribeRequest): Observable<proto.DescribeResponse> {
    return of({
      correlationId: request.correlationId ?? crypto.randomUUID(),
      capabilities: [
        proto.Capability.CAPABILITY_SEARCH,
        proto.Capability.CAPABILITY_FETCH,
        proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
        proto.Capability.CAPABILITY_LIST_LANGUAGES,
        proto.Capability.CAPABILITY_LIST_PLATFORMS,
        proto.Capability.CAPABILITY_LIST_CATEGORIES,
        proto.Capability.CAPABILITY_LIST_MECHANICS,
        proto.Capability.CAPABILITY_FETCH_GAMES,
        proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
        proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
        proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
        proto.Capability.CAPABILITY_FETCH_PRODUCT,
      ],
      coverage: {
        platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
        contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME, proto.ContentType.CONTENT_TYPE_EXPANSION],
        gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME],
      },
      filterableAxes: [
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
        proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT,
      ],
      languageCodeFormats: {
        acceptedRequestFormats: [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47],
        responseFormat: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
        passthroughSearchLanguage: false,
      },
      contentFormat: proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT,
      // It draws from no real upstream (#925).
      upstream: proto.Upstream.UPSTREAM_UNSPECIFIED,
      fetchGamesMaxIds: STUB_FETCH_GAMES_MAX_IDS,
    });
  }

  check(_request: proto.HealthCheckRequest): Observable<proto.HealthCheckResponse> {
    return of({ status: proto.HealthCheckResponse_ServingStatus.SERVING });
  }

  listLanguages(request: proto.ListLanguagesRequest): Observable<proto.ListLanguagesResponse> {
    return of({
      correlationId: request.correlationId ?? crypto.randomUUID(),
      languages: STUB_LANGUAGES,
    });
  }

  /** Serves every list, so each list job runs against it in the e2e suites (#718). */
  listPlatforms(request: proto.ListPlatformsRequest): Observable<proto.ListPlatformsResponse> {
    return of({ correlationId: request.correlationId ?? crypto.randomUUID(), platforms: STUB_PLATFORMS });
  }

  listCategories(request: proto.ListCategoriesRequest): Observable<proto.ListCategoriesResponse> {
    return of({ correlationId: request.correlationId ?? crypto.randomUUID(), categories: STUB_CATEGORIES });
  }

  listMechanics(request: proto.ListMechanicsRequest): Observable<proto.ListMechanicsResponse> {
    return of({ correlationId: request.correlationId ?? crypto.randomUUID(), mechanics: STUB_MECHANICS });
  }

  /**
   * Each game whose title contains the query, ignoring case, whose content
   * type the filter names, if it names any, and whose publish year and player
   * counts fit the filter's ranges, if it gives them; paged by `offset` and
   * `limit`. It ignores a play-time range: it doesn't declare play time, so
   * the e2e suites cover a DataGateway a play-time search skips. A search that
   * keeps unknown play times still asks it, and the server checks the play
   * times its results carry (#869).
   */
  searchGames(request: proto.GatewaySearchRequest): Observable<proto.GatewaySearchResult> {
    const query = request.query.trim().toLowerCase();
    const offset = request.offset ?? 0;
    const contentTypes = request.filter?.contentTypes ?? [];
    const matches = STUB_GAMES.filter(
      (game) =>
        game.title.toLowerCase().includes(query) &&
        (contentTypes.length === 0 || contentTypes.includes(game.contentType)) &&
        inYearRange(request.filter?.publishYear, game.yearPublished) &&
        supportsPlayerCount(request.filter?.playerCount, game.minPlayers, game.maxPlayers),
    );
    const page = matches.slice(offset, request.limit === undefined ? undefined : offset + request.limit);

    return this.stream(request.correlationId, page);
  }

  /** Each of its fixtures one at a time (#925). */
  fetchGames(request: proto.FetchGamesRequest): Observable<proto.FetchGamesResponse> {
    return fetchEachGame(request, (one) => this.fetchGame(one), STUB_FETCH_GAMES_MAX_IDS);
  }

  fetchGame(request: proto.FetchGameRequest): Observable<proto.FetchGameResponse> {
    const game = STUB_GAMES.find((candidate) => candidate.externalId === request.externalId);

    return of(
      game
        ? { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_RESULT, game }
        : {
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
            message: `No game found for externalId '${request.externalId}'`,
          },
    );
  }

  fetchExpansions(request: proto.FetchExpansionsRequest): Observable<proto.GatewaySearchResult> {
    const expansions = STUB_GAMES.filter((game) => game.baseGameExternalIds.includes(request.baseExternalId));

    return this.stream(request.correlationId, expansions);
  }

  /**
   * The family's games from the fixtures, paged by `offset` and `limit`. The
   * last frame carries the number of games in the family, so the page's
   * `total` is known; a family it has no list for answers a `total` of 0
   * (#1450).
   */
  fetchFamilyGames(request: proto.FetchFamilyGamesRequest): Observable<proto.GatewaySearchResult> {
    // The id comes from a request, so only the list's own keys count: `constructor`
    // must not reach a prototype member (#1450).
    const games = Object.hasOwn(STUB_FAMILY_GAMES, request.familyExternalId)
      ? STUB_FAMILY_GAMES[request.familyExternalId]
      : [];

    return this.stream(
      request.correlationId,
      games.slice(request.offset, request.offset + request.limit),
      games.length,
    );
  }

  /**
   * It draws from no real upstream, so it has no upstream accounts: describe
   * doesn't declare the lookup, and the server never asks (#1226).
   */
  findUpstreamAccount(_request: proto.FindUpstreamAccountRequest): Observable<proto.FindUpstreamAccountResponse> {
    return unsupportedOperation('FindUpstreamAccount');
  }

  /** Each product whose title contains the query, ignoring case (#1572). */
  searchProducts(request: proto.SearchProductsRequest): Observable<proto.GatewayProductResult> {
    const query = request.query.trim().toLowerCase();

    return this.productPage(
      request,
      STUB_PRODUCTS.filter((product) => product.title.toLowerCase().includes(query)),
      request.limit,
    );
  }

  /** The products that link to the game (#1572). */
  fetchProductsForGame(request: proto.FetchProductsForGameRequest): Observable<proto.GatewayProductResult> {
    return this.productPage(
      request,
      STUB_PRODUCTS.filter((product) =>
        product.gameLinks.some((link) => link.gameExternalId === request.gameExternalId),
      ),
      // Over gRPC a limit of 0 arrives missing, and still asks for no products (#1572).
      request.limit ?? 0,
    );
  }

  /** A product by its own external ID, so a version's answers NOT_FOUND (#1572). */
  fetchProduct(request: proto.FetchProductRequest): Observable<proto.FetchProductResponse> {
    const product = STUB_PRODUCTS.find((candidate) => candidate.externalId === request.externalId);

    return of(
      product
        ? { correlationId: request.correlationId, status: proto.ResultStatus.RESULT_STATUS_RESULT, product }
        : {
            correlationId: request.correlationId,
            status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
            message: `No product found for externalId '${request.externalId}'`,
          },
    );
  }

  /**
   * A product list's page: narrowed by publish year, the one declared axis
   * that applies to products, then by kind, then paged. The last frame's
   * `total` counts the products before the kinds (#1572).
   */
  private productPage(
    request: proto.SearchProductsRequest | proto.FetchProductsForGameRequest,
    products: readonly proto.ProductData[],
    limit: number | undefined,
  ): Observable<proto.GatewayProductResult> {
    const inRange = products.filter((product) => inYearRange(request.filter?.publishYear, product.yearPublished));
    const kinds = request.productKinds ?? [];
    const offset = request.offset ?? 0;
    const page = inRange
      .filter((product) => kinds.length === 0 || kinds.includes(product.kind))
      .slice(offset, limit === undefined ? undefined : offset + limit);

    return from<proto.GatewayProductResult[]>([
      ...page.map((product) => ({
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        product: toProductSearchData(product),
        filteredAfterPaging: false,
      })),
      {
        correlationId: request.correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        total: inRange.length,
        filteredAfterPaging: false,
      },
    ]);
  }

  private stream(
    correlationId: string,
    games: readonly proto.GameData[],
    total?: number,
  ): Observable<proto.GatewaySearchResult> {
    return from<proto.GatewaySearchResult[]>([
      ...games.map((game) => ({
        correlationId,
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: toSearchData(game),
      })),
      {
        correlationId,
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        ...(total === undefined ? {} : { total }),
      },
    ]);
  }

  /** Nothing to release: the stub answers from its fixtures (#1082). */
  dispose(): void {
    return undefined;
  }
}
