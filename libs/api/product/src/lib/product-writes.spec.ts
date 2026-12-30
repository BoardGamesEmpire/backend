import { Reach } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { HttpStatus } from '@nestjs/common';
import { updateProduct } from './product-writes';

/** The rules `@bge/product` decides from one row. Those needing more are pinned against Postgres. */
describe('updateProduct', () => {
  let db: MockDatabaseService;

  const arrange = (isServiceAccount: boolean) =>
    db.product.findUnique.mockResolvedValue({
      createdById: 'creator-1',
      createdBy: { isServiceAccount },
      deletedAt: null,
      gameType: null,
      id: 'product-1',
      kind: 'Book',
      parentId: null,
      platformId: null,
      reach: 'Public',
      updatedById: null,
    } as never);

  const update = (reach: Reach) => updateProduct(db as never, 'product-1', { reach, updatedById: 'user-1' });

  beforeEach(() => {
    db = createMockDatabaseService();
    db.product.update.mockResolvedValue({ id: 'product-1' } as never);
    db.product.updateMany.mockResolvedValue({ count: 0 });
  });

  // An imported product belongs to the server, and everyone sees it (#1576).
  it.each([Reach.Private, Reach.Friends, Reach.FriendsOfFriends, Reach.ExtendedNetwork])(
    'refuses to narrow a server-owned product to %s, and writes nothing',
    async (reach) => {
      arrange(true);

      const error = await update(reach).catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({ code: 'PRODUCT_SERVER_OWNED_STAYS_PUBLIC' });
      expect((error as { getStatus(): number }).getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(db.product.update).not.toHaveBeenCalled();
    },
  );

  it('keeps a server-owned product Public when told to', async () => {
    arrange(true);

    await expect(update(Reach.Public)).resolves.toEqual({ id: 'product-1' });
  });

  it('lets a user’s own product be narrowed', async () => {
    arrange(false);

    await expect(update(Reach.Private)).resolves.toEqual({ id: 'product-1' });
  });
});
