import { Action, DatabaseService, isPrismaDependentRecordNotFoundError, Prisma, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { ProductDetailDto, ProductGameLinkDto, ProductVersionDto } from './dto';
import type { ProductDetailRow } from './product-detail.select';
import { PRODUCT_DETAIL_SELECT, PRODUCT_VERSION_SELECT } from './product-detail.select';
import { productNotFound } from './product.errors';

/**
 * A live product that can be shown: not deleted, and for a version not the
 * version of a deleted product, whose facts it would show (#1571).
 */
const SHOWABLE_PRODUCT = {
  deletedAt: null,
  OR: [{ parentId: null }, { parent: { is: { deletedAt: null } } }],
} satisfies Prisma.ProductWhereInput;

/** The fields of a linked game `GET /products/:id` sends. */
const LINKED_GAME_SELECT = {
  id: true,
  title: true,
  thumbnail: true,
  contentType: true,
  gameType: true,
} as const satisfies Prisma.GameSelect;

@Injectable()
export class ProductService {
  private readonly logger = new Logger(ProductService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * A product the actor may read, with its links to games and, unless it is a
   * version, its versions (#1571). A version shows its main product's
   * platform, game type and games.
   *
   * The links and versions are reads of their own, run only once the actor has
   * been allowed to read the product, and outside that read's `try`, so a
   * failure of one is never reported as a 404 or 403 of the product.
   */
  async getProduct(id: string): Promise<ProductDetailDto> {
    const { parent, languages, ...product } = await this.readProduct(id);
    const [versions, games] = await Promise.all([
      product.parentId === null ? this.readVersions(id) : [],
      this.readGames(product.parentId ?? id),
    ]);
    // A version's own platform and game type are null: they are its parent's.
    const { gameType, platform } = parent ?? product;

    return {
      ...product,
      gameType,
      platform,
      languages: languages.map(({ languageTag }) => languageTag),
      games,
      versions,
    };
  }

  private async readProduct(id: string): Promise<ProductDetailRow> {
    try {
      return await this.db.product.findUniqueOrThrow({
        where: {
          id,
          ...SHOWABLE_PRODUCT,
          // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.Product, Action.read),
        },

        select: PRODUCT_DETAIL_SELECT,
      });
    } catch (error) {
      return this.refuseProductRead(id, error);
    }
  }

  /**
   * The failure of a read of one product by id: 404 when no showable product
   * has the id, 403 when one does but the actor may not read it. Any other
   * error is rethrown, as `GameService` answers a failed game read (#238).
   */
  private async refuseProductRead(id: string, error: unknown): Promise<never> {
    if (error instanceof HttpException && error.getStatus() < 500) {
      throw error;
    }

    if (isPrismaDependentRecordNotFoundError(error)) {
      this.logger.debug(`Fetching product with id ${id}: the scoped read matched no row`);
      const showable = await this.db.product.count({ where: { id, ...SHOWABLE_PRODUCT } });
      if (showable === 0) {
        throw productNotFound(id);
      }

      throw new ForbiddenException(t('common.forbidden.view'));
    }

    logFailure(this.logger, `Error fetching product with id ${id}`, error);
    throw error;
  }

  /** The live versions of a product the actor may read, oldest first and unknown years last (#1571). */
  private async readVersions(parentId: string): Promise<ProductVersionDto[]> {
    const versions = await this.db.product.findMany({
      where: this.scopeComposer.compose(ResourceType.Product, Action.read, { parentId, deletedAt: null }),
      select: PRODUCT_VERSION_SELECT,
      orderBy: [{ publishYear: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });

    return versions.map(({ languages, ...version }) => ({
      ...version,
      languages: languages.map(({ languageTag }) => languageTag),
    }));
  }

  /**
   * The links of `productId` to the games the actor may read, by game title,
   * then game id (#1571). The games are a top-level read, never a relation of
   * the links: an actor with no `Game` read has deny-all conditions, which
   * Prisma drops in an `include` or a relation filter, and every game would be
   * listed.
   */
  private async readGames(productId: string): Promise<ProductGameLinkDto[]> {
    const links = await this.db.productGame.findMany({ where: { productId }, select: { gameId: true, role: true } });
    if (links.length === 0) {
      return [];
    }

    const games = await this.db.game.findMany({
      where: this.scopeComposer.compose(ResourceType.Game, Action.read, {
        id: { in: links.map(({ gameId }) => gameId) },
        deletedAt: null,
      }),
      select: LINKED_GAME_SELECT,
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
    const roles = new Map(links.map(({ gameId, role }) => [gameId, role]));

    // Built from the games, so a link whose game didn't come back is left out.
    return games.flatMap((game) => {
      const role = roles.get(game.id);

      return role === undefined ? [] : [{ role, game }];
    });
  }
}
