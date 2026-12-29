import type { Prisma } from '@bge/database';
import { Action, DatabaseService, ResourceType } from '@bge/database';
import { AbilityService, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
import { productListScope } from '@bge/product';
import { Injectable, Logger } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { defer, from } from 'rxjs';
import type { ProductSearchGameLink, ProductSearchResult } from './dto/product-search-response.dto';
import type { LocalProductSearchQuery } from './product-search-filter';
import { productFilterConditions } from './product-search-filter';

/** Marks a `where` as {@link LocalProductSearchService.scope}'s, as `LocalSearchScope` marks a game's (#472). */
declare const composedForLocalProductSearch: unique symbol;

/** The `where` a local product search reads within. Only {@link LocalProductSearchService.scope} makes one. */
export type LocalProductSearchScope = Prisma.ProductWhereInput & { readonly [composedForLocalProductSearch]: true };

/** A page of the products on this server that match a search. */
export interface LocalProductSearchPage {
  hasMore: boolean;
  products: ProductSearchResult[];
}

const LOCAL_PRODUCT_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  kind: true,
  gameType: true,
  publishYear: true,
  thumbnail: true,
  averageRating: true,
  platform: { select: { id: true, name: true, abbreviation: true, platformType: true } },
  sources: { select: { sourceUrl: true }, take: 1 },

  // The links alone, never the games through them: see `linkedGames`.
  gameLinks: { select: { gameId: true, role: true } },
} as const satisfies Prisma.ProductSelect;

type LocalProductRow = Prisma.ProductGetPayload<{ select: typeof LOCAL_PRODUCT_SELECT }>;

/**
 * This server's half of a product search (#1574): main products matching
 * the title, within {@link scope}.
 */
@Injectable()
export class LocalProductSearchService {
  private readonly logger = new Logger(LocalProductSearchService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ability: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * The `where` a local product search reads within: the set
   * {@link productListScope} names, clipped by the acting user's ceiling.
   *
   * Synchronous, and called before the search begins, so that a refusal to
   * build it is never answered as "no products found". An actor with no user
   * behind it is refused, as for a game search (#395).
   */
  scope(): LocalProductSearchScope {
    const userId = resolveScopeSubjectId(this.ability);

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- LocalProductSearchScope's brand is declared and never present at runtime; this is the one place that mints it (#1574)
    return this.scopeComposer.compose(
      ResourceType.Product,
      Action.read,
      productListScope(userId),
    ) as LocalProductSearchScope;
  }

  /** A page of the matching products. Fails when a read fails, for the caller to answer. */
  search(query: LocalProductSearchQuery, scope: LocalProductSearchScope): Observable<LocalProductSearchPage> {
    return defer(() => from(this.readPage(query, scope)));
  }

  private async readPage(
    query: LocalProductSearchQuery,
    scope: LocalProductSearchScope,
  ): Promise<LocalProductSearchPage> {
    const { pageSize, offset } = query;

    // Not the search text: an Admin can follow this line (#876).
    this.logger.debug(`Performing local product search with limit=${pageSize} and offset=${offset}`);

    const rows = await this.db.product.findMany({
      where: {
        AND: [
          scope,
          // Versions are found through their main product, never themselves.
          { parentId: null, title: { contains: query.query, mode: 'insensitive' } },
          ...productFilterConditions(query),
        ],
      },

      select: LOCAL_PRODUCT_SELECT,
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
      // One past the page says whether there's more.
      take: pageSize + 1,
      skip: offset,
    });

    const page = rows.slice(0, pageSize);
    const games = await this.linkedGames(page);

    return { hasMore: rows.length > pageSize, products: page.map((row) => toResult(row, games)) };
  }

  /**
   * The games the page's products link to that the actor may read, by title,
   * then game id, read once for the whole page. A top-level read, never a
   * relation of the links: an actor with no `Game` read has deny-all
   * conditions, which Prisma drops in an `include` or a relation filter, and
   * every game would be listed.
   */
  private async linkedGames(rows: readonly LocalProductRow[]): Promise<readonly { id: string; title: string }[]> {
    const gameIds = [...new Set(rows.flatMap(({ gameLinks }) => gameLinks.map(({ gameId }) => gameId)))];
    if (gameIds.length === 0) {
      return [];
    }

    return this.db.game.findMany({
      where: this.scopeComposer.compose(ResourceType.Game, Action.read, { id: { in: gameIds }, deletedAt: null }),
      select: { id: true, title: true },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
  }
}

/** A product as a search result, its links built from `games`, so one whose game didn't come back is left out. */
function toResult(row: LocalProductRow, games: readonly { id: string; title: string }[]): ProductSearchResult {
  const roles = new Map(row.gameLinks.map(({ gameId, role }) => [gameId, role]));
  const links = games.flatMap(({ id, title }): ProductSearchGameLink[] => {
    const role = roles.get(id);

    return role === undefined ? [] : [{ gameId: id, title, role }];
  });
  const { platform } = row;
  const sourceUrl = row.sources[0]?.sourceUrl;

  return {
    entity: 'product',
    externalId: row.id,
    productId: row.id,
    inSystem: true,
    title: row.title,
    ...(row.subtitle !== null && { subtitle: row.subtitle }),
    kind: row.kind,
    gameType: row.gameType,
    ...(platform && {
      platform: {
        externalId: platform.id,
        name: platform.name,
        abbreviation: platform.abbreviation ?? undefined,
        platformType: platform.platformType.toString(),
      },
    }),
    ...(row.publishYear !== null && { yearPublished: row.publishYear }),
    ...(row.thumbnail && { thumbnailUrl: row.thumbnail }),
    ...(sourceUrl && { sourceUrl }),
    ...(row.averageRating !== null && { averageRating: row.averageRating }),
    games: links,
  };
}
