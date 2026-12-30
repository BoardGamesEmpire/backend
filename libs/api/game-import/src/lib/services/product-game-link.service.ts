import { DatabaseService, ProductGameRole, retryOnConflict } from '@bge/database';
import type { ImportedGameLink, ProductLinkInput } from '@bge/product';
import { addMissingProductGameLinks } from '@bge/product';
import { Injectable } from '@nestjs/common';
import { PRODUCT_TRANSACTION_TIMEOUT_MS } from '../constants/product-transaction.constants';

/**
 * Links imported products and games, whichever of the two is stored second
 * (#1576). A product's DataGateway link stores the external ids of the games it
 * names, and a game's stores its own id. Each side commits its own before it
 * looks for the other, so whichever looks second finds it. Both may, and a
 * link is made once.
 */
@Injectable()
export class ProductGameLinkService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Links a stored product to the games of `links` the game catalog holds, and
   * answers the external ids of those to add, in the order sent: every Plays
   * and Adds game the catalog lacks, and, when it has none of the Supports and
   * Component games, the first of those it lacks.
   *
   * A deleted game is neither linked nor added: importing it again wouldn't
   * bring it back. Nor is a Plays game when the product has no platform, since
   * the product can't take that link. A re-import adds both once it has one.
   */
  async linkProduct({
    gatewayId,
    productId,
    links: sent,
  }: {
    gatewayId: string;
    links: readonly ImportedGameLink[];
    productId: string;
  }): Promise<{ gamesToAdd: string[] }> {
    if (sent.length === 0) {
      return { gamesToAdd: [] };
    }

    // The stored one: a re-import that names no platform keeps the product's.
    const product = await this.db.product.findUnique({ where: { id: productId }, select: { platformId: true } });
    const links = product?.platformId ? sent : sent.filter(({ role }) => role !== ProductGameRole.Plays);

    const sources = await this.db.gameSource.findMany({
      where: { gatewayId, externalId: { in: links.map(({ externalId }) => externalId) } },
      select: { externalId: true, gameId: true, game: { select: { deletedAt: true } } },
    });
    const held = new Map(sources.map((source) => [source.externalId, source]));

    const found = links.flatMap(({ externalId, role }): ProductLinkInput[] => {
      const source = held.get(externalId);

      return source !== undefined && source.game.deletedAt === null ? [{ gameId: source.gameId, role }] : [];
    });
    if (found.length > 0) {
      await this.addLinks(productId, found);
    }

    const supporting = links.filter(({ role }) => isSupporting(role));
    const catalogHasOne = supporting.some(({ externalId }) => held.get(externalId)?.game.deletedAt === null);
    const oneToAdd = catalogHasOne ? undefined : supporting.find(({ externalId }) => !held.has(externalId));

    return {
      gamesToAdd: links
        .filter((link) => !held.has(link.externalId) && (!isSupporting(link.role) || link === oneToAdd))
        .map(({ externalId }) => externalId),
    };
  }

  /**
   * Links a stored game to the live products whose DataGateway link names it and
   * that have no link to it. A product deleted in the meantime takes none, and
   * doesn't fail the game's import.
   */
  async linkGame({
    externalId,
    gameId,
    gatewayId,
  }: {
    externalId: string;
    gameId: string;
    gatewayId: string;
  }): Promise<void> {
    // `hasEvery` is Postgres's `@>`, which the GIN indexes serve; `has` isn't.
    const named = { hasEvery: [externalId] };
    const sources = await this.db.productSource.findMany({
      where: {
        gatewayId,
        OR: [
          { playsExternalIds: named },
          { addsExternalIds: named },
          { supportsExternalIds: named },
          { componentExternalIds: named },
        ],
        product: { deletedAt: null, gameLinks: { none: { gameId } } },
      },
      select: {
        productId: true,
        playsExternalIds: true,
        addsExternalIds: true,
        supportsExternalIds: true,
        componentExternalIds: true,
      },
      orderBy: { productId: 'asc' },
    });

    for (const source of sources) {
      // The strongest role that names the game: a list is one of the four.
      const role = source.playsExternalIds.includes(externalId)
        ? ProductGameRole.Plays
        : source.addsExternalIds.includes(externalId)
          ? ProductGameRole.Adds
          : source.supportsExternalIds.includes(externalId)
            ? ProductGameRole.Supports
            : ProductGameRole.Component;

      await this.addLinks(source.productId, [{ gameId, role }]);
    }
  }

  private async addLinks(productId: string, links: readonly ProductLinkInput[]): Promise<void> {
    await retryOnConflict(() =>
      this.db.$transaction((tx) => addMissingProductGameLinks(tx, productId, links), {
        timeout: PRODUCT_TRANSACTION_TIMEOUT_MS,
      }),
    );
  }
}

/** A role that only helps at the table, or is one piece of a game: one such game is enough. */
function isSupporting(role: ProductGameRole): boolean {
  return role === ProductGameRole.Supports || role === ProductGameRole.Component;
}
