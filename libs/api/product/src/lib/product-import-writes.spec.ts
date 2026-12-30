import { ProductGameRole, ProductKind } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { addMissingProductGameLinks, importProduct } from './product-import-writes';

/** What an import writes is pinned against Postgres. These are the two things a row can't show (#1576). */
describe('product import writes (#1576)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  // The user before the product, the order an account deletion takes them in.
  it('locks the service account before it looks for the DataGateway link', async () => {
    const stopped = new Error('stop at the lookup');
    db.productSource.findUnique.mockRejectedValue(stopped);

    await expect(
      importProduct(db as never, {
        artistIds: [],
        designerIds: [],
        externalId: 'thing:1',
        gameLinks: [],
        gameType: null,
        gatewayId: 'gateway-1',
        kind: ProductKind.Book,
        ownerId: 'service-1',
        platformId: null,
        publisherIds: [],
        title: 'A product',
        versions: [],
      }),
    ).rejects.toBe(stopped);

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.productSource.findUnique.mock.invocationCallOrder[0],
    );
  });

  it('writes no link for a product that no longer exists', async () => {
    db.product.findUnique.mockResolvedValue(null);

    await expect(
      addMissingProductGameLinks(db as never, 'product-1', [{ gameId: 'game-1', role: ProductGameRole.Adds }]),
    ).resolves.toEqual([]);
    expect(db.productGame.createManyAndReturn).not.toHaveBeenCalled();
  });
});
