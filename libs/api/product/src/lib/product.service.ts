import { sanitizeMarkdown } from '@bge/content-format';
import {
  Action,
  createOrReplay,
  DatabaseService,
  isPrismaDependentRecordNotFoundError,
  normalizeClientRequestId,
  Prisma,
  ProductGameRole,
  ProductKind,
  Reach,
  ResourceType,
  SHOWABLE_PRODUCT,
} from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import { pickDefined } from '@bge/shared';
import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import type {
  CreateProductDto,
  ProductDetailDto,
  ProductGameLinkDto,
  ProductVersionDto,
  UpdateProductDto,
} from './dto';
import { PRODUCT_DESCRIPTION_MAX_LENGTH } from './dto';
import type { ProductDetailRow } from './product-detail.select';
import { PRODUCT_DETAIL_SELECT, PRODUCT_VERSION_SELECT } from './product-detail.select';
import {
  createProduct,
  removeProductGameLink,
  setProductGameLink,
  softDeleteProduct,
  updateProduct,
} from './product-writes';
import { productDescriptionTooLong, productGameNotFound, productNotFound } from './product.errors';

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
    private readonly permissions: PermissionsService,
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
    return this.withRelations(await this.readProduct(id));
  }

  /**
   * Makes a product of the acting user's own (#1577). Every game it links to
   * must be one they can read: a game that is missing, deleted or hidden from
   * them answers the same `PRODUCT_GAME_NOT_FOUND`.
   *
   * Keyed by `clientRequestId` through `createOrReplay` (ADR 0002). A repeat
   * answers the product the key made, deleted since or not, and checks nothing
   * the create checks, so a game that has gone Private since doesn't refuse
   * the retry.
   */
  async create(dto: CreateProductDto): Promise<ProductDetailDto> {
    const userId = this.abilityService.getActingUserId();
    const {
      clientRequestId: sentKey,
      description,
      games = [],
      kind = ProductKind.Other,
      reach = Reach.Private,
      ...fields
    } = dto;

    const clientRequestId = normalizeClientRequestId(sentKey);

    const { row, replayed } = await createOrReplay<{ id: string }>({
      clientRequestId,
      find: (key) =>
        this.db.product.findUnique({
          where: { createdById_clientRequestId: { createdById: userId, clientRequestId: key } },
          select: { id: true },
        }),
      label: 'product create',
      logger: this.logger,
      create: () => {
        const sanitized = this.sanitizedDescription(description);

        return this.db.$transaction(async (tx) => {
          await this.assertGamesReadable(
            tx,
            games.map(({ gameId }) => gameId),
          );

          return createProduct(tx, {
            ...fields,
            clientRequestId,
            createdById: userId,
            description: sanitized,
            kind,
            links: games,
            reach,
          });
        });
      },
    });

    if (!replayed) {
      // The creator gains grants scoped to what they created.
      await this.permissions.invalidateUser(userId);
    }

    return this.writtenProduct(row.id);
  }

  /**
   * Changes a product the actor may update (#1577). `null` clears a nullable
   * field. A description sent back as it is stored is left alone, however
   * long: an import may have stored one past the cap, and it is Markdown the
   * server already sanitized.
   */
  async update(id: string, dto: UpdateProductDto): Promise<ProductDetailDto> {
    const changes = pickDefined(dto);
    if (Object.keys(changes).length === 0) {
      throw new BadRequestException(t('common.at_least_one_field'));
    }

    const userId = this.abilityService.getActingUserId();
    const existing = await this.readForWrite(id, 'update');
    const description =
      changes.description === existing.description ? undefined : this.sanitizedDescription(changes.description);

    await this.db.$transaction((tx) => updateProduct(tx, id, { ...changes, description, updatedById: userId }));

    return this.writtenProduct(id);
  }

  /** Deletes a product the actor may delete, with its versions (#1577). */
  async delete(id: string): Promise<ProductDetailDto> {
    const userId = this.abilityService.getActingUserId();
    await this.readForWrite(id, 'delete');
    await this.db.$transaction((tx) => softDeleteProduct(tx, id, userId));

    return this.writtenProduct(id);
  }

  /**
   * Links a product the actor may update to a game, or changes what it does
   * for one it is linked to (#1577). A new link needs a game the actor can
   * read. A link that stands doesn't: the actor may have lost sight of the
   * game since, and still corrects their own product. A deleted game is the
   * exception: its link can only be removed.
   */
  async setGameLink(id: string, gameId: string, role: ProductGameRole): Promise<ProductDetailDto> {
    await this.readForWrite(id, 'update');
    await this.db.$transaction((tx) =>
      setProductGameLink(tx, id, { gameId, role }, () => this.assertGamesReadable(tx, [gameId])),
    );

    return this.writtenProduct(id);
  }

  /** Removes a product's link to a game, whether or not the actor can read the game (#1577). */
  async removeGameLink(id: string, gameId: string): Promise<ProductDetailDto> {
    await this.readForWrite(id, 'update');
    await this.db.$transaction(async (tx) => {
      if (!(await removeProductGameLink(tx, id, gameId))) {
        throw productGameNotFound(gameId);
      }
    });

    return this.writtenProduct(id);
  }

  /**
   * The product a write is about, read under the action's own conditions
   * before the write and outside it, so a refusal names what the actor tried
   * (#1577). The conditions name only the creator, whom no write changes, and
   * `deletedAt`, which `lockLiveProduct` tests again under the lock.
   */
  private async readForWrite(id: string, action: 'update' | 'delete'): Promise<{ description: string | null }> {
    try {
      return await this.db.product.findUniqueOrThrow({
        where: {
          id,
          ...SHOWABLE_PRODUCT,
          // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.Product, Action[action]),
        },

        select: { description: true },
      });
    } catch (error) {
      return this.refuseProduct(id, error, action);
    }
  }

  /**
   * The product a write answers with: the shape `GET /products/:id` sends,
   * without its read rule or `SHOWABLE_PRODUCT`. The actor just wrote it, an
   * API key may write what it may not read, and a replay may answer a product
   * deleted since. Its links and versions keep their read rules.
   */
  private async writtenProduct(id: string): Promise<ProductDetailDto> {
    return this.withRelations(
      await this.db.product.findUniqueOrThrow({ where: { id }, select: PRODUCT_DETAIL_SELECT }),
    );
  }

  private async withRelations({ parent, languages, ...product }: ProductDetailRow): Promise<ProductDetailDto> {
    const { id } = product;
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
      return this.refuseProduct(id, error, 'view');
    }
  }

  /**
   * The failure of a scoped read of one product by id: 404 when no showable
   * product has the id, 403 when one does but the actor may not `action` it.
   * Any other error is rethrown, as `GameService` answers a failed game read
   * (#238).
   */
  private async refuseProduct(id: string, error: unknown, action: 'view' | 'update' | 'delete'): Promise<never> {
    if (error instanceof HttpException && error.getStatus() < 500) {
      throw error;
    }

    if (isPrismaDependentRecordNotFoundError(error)) {
      this.logger.debug(`Reading product with id ${id} to ${action} it: the scoped read matched no row`);
      const showable = await this.db.product.count({ where: { id, ...SHOWABLE_PRODUCT } });
      if (showable === 0) {
        throw productNotFound(id);
      }

      throw new ForbiddenException(t(`common.forbidden.${action}`));
    }

    logFailure(this.logger, `Error reading product with id ${id}`, error);
    throw error;
  }

  /**
   * Refuses the first of `gameIds` the actor can't read, or that is deleted,
   * as a game that doesn't exist (#1577). One top-level read, so an actor with
   * no `Game` read is refused: deny-all conditions are dropped from a relation
   * filter.
   */
  private async assertGamesReadable(tx: Prisma.TransactionClient, gameIds: readonly string[]): Promise<void> {
    if (gameIds.length === 0) {
      return;
    }

    const games = await tx.game.findMany({
      where: this.scopeComposer.compose(ResourceType.Game, Action.read, { id: { in: [...gameIds] }, deletedAt: null }),
      select: { id: true },
    });
    const readable = new Set(games.map(({ id }) => id));
    const unreadable = gameIds.find((gameId) => !readable.has(gameId));
    if (unreadable !== undefined) {
      throw productGameNotFound(unreadable);
    }
  }

  /** A description as it is stored: refused past the cap, and with its raw HTML removed (#1577). */
  private sanitizedDescription<T extends null | undefined>(description: string | T): string | T {
    if (typeof description === 'string' && description.length > PRODUCT_DESCRIPTION_MAX_LENGTH) {
      throw productDescriptionTooLong(PRODUCT_DESCRIPTION_MAX_LENGTH);
    }

    return sanitizeMarkdown(description);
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
