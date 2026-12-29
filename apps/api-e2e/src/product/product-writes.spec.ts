import type { Prisma } from '@bge/database';
import { GameType, ProductGameRole, ProductKind, Reach } from '@bge/database';
import type { CreateProductInput } from '@bge/product';
import {
  addProductVersion,
  createProduct,
  removeProductGameLink,
  setProductGameLink,
  softDeleteProduct,
  updateProduct,
} from '@bge/product';
import { randomUUID } from 'node:crypto';
import { arrangeUser } from '../database/play-fixtures';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * The rules `@bge/product` holds that need more than one row (#1571): a
 * product's platform, its links, the depth of its versions and what a version
 * copies from its parent. The functions are called directly, each in a
 * transaction of its own, as a route or a job calls them, so a rule is judged
 * apart from what a route checks first.
 */
describe('writing products (#1571)', () => {
  let db: TestDatabase;
  let createdById: string;

  beforeAll(() => {
    db = createTestDatabase();
  });

  beforeEach(async () => {
    createdById = await arrangeUser(db.client);
  });

  afterAll(async () => {
    await db.close();
  });

  const inTransaction = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    db.client.$transaction(run);

  const create = (input: Partial<CreateProductInput> = {}) =>
    inTransaction((tx) =>
      createProduct(tx, {
        createdById,
        kind: ProductKind.Book,
        reach: Reach.Private,
        title: 'e2e product',
        ...input,
      }),
    );

  const addVersion = (parentId: string, title = 'e2e version', languageTagIds?: readonly string[]) =>
    inTransaction((tx) => addProductVersion(tx, parentId, { languageTagIds, title }));

  const arrangeGame = async (data: Partial<Prisma.GameUncheckedCreateInput> = {}) =>
    (await db.client.game.create({ data: { title: 'e2e game', ...data }, select: { id: true } })).id;

  const linksOf = (productId: string) =>
    db.client.productGame.findMany({ where: { productId }, select: { gameId: true, role: true } });

  const productCount = () => db.client.product.count();

  const read = (id: string) => db.client.product.findUniqueOrThrow({ where: { id } });

  const link = (productId: string, gameId: string, role: ProductGameRole) =>
    inTransaction((tx) => setProductGameLink(tx, productId, { gameId, role }));

  const unlink = (productId: string, gameId: string) =>
    inTransaction((tx) => removeProductGameLink(tx, productId, gameId));

  const update = (id: string, changes: Omit<Parameters<typeof updateProduct>[2], 'updatedById'>) =>
    inTransaction((tx) => updateProduct(tx, id, { updatedById: createdById, ...changes }));

  /**
   * Runs `first` in a transaction and holds it open, starts `second` in
   * another, and lets `first` commit only once `second` is waiting on a lock it
   * holds. `second`'s outcome is what is returned. A `second` that finishes
   * without waiting fails here: it decided on the state `first` had not yet
   * committed, which is the race the row lock exists to close.
   */
  async function behind<T>(
    first: (tx: Prisma.TransactionClient) => Promise<unknown>,
    second: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return withBarrier(async (barrier) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });

      let holding!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        holding = resolve;
      });

      const holder = db.client.$transaction(
        async (tx) => {
          await first(tx);
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          holding(pid);
          await released;
        },
        { timeout: 20_000 },
      );
      // A failure in `first` rejects before `held` ever resolves.
      const heldBy = await Promise.race([held, holder.then(() => Promise.reject(new Error('never held')))]);

      let settled: string | undefined;
      const waiter = db.client.$transaction(second, { timeout: 20_000 });
      waiter.then(
        () => (settled = 'it succeeded'),
        (error: unknown) => (settled = `it failed: ${String(error)}`),
      );

      try {
        await expectLockWaiter(barrier, { description: 'the second write', heldBy, settledEarly: () => settled });
      } finally {
        release();
        await holder;
      }

      return waiter;
    });
  }

  /** `tx`, with its `product[method]` held back until `pause` resolves. */
  function pausingBefore(
    tx: Prisma.TransactionClient,
    method: 'create' | 'update',
    pause: () => Promise<void>,
  ): Prisma.TransactionClient {
    const product = new Proxy(tx.product, {
      get: (delegate, property) =>
        property === method
          ? async (args: unknown) => {
              await pause();

              return Reflect.apply(delegate[method], delegate, [args]);
            }
          : Reflect.get(delegate, property),
    });

    return new Proxy(tx, {
      get: (client, property) => (property === 'product' ? product : Reflect.get(client, property)),
    });
  }

  /**
   * Runs `write` in a transaction paused just before it calls
   * `tx.product[pausedAt]`, so it holds its product row and has written
   * nothing, then deletes the account of `userId`, and lets the write go on
   * once the deletion is waiting on it. Both must succeed: a write that had not
   * locked the user first would leave each waiting on the other, and Postgres
   * would abort one.
   */
  async function deletingAccountDuring(
    userId: string,
    pausedAt: 'create' | 'update',
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<void> {
    await withBarrier(async (barrier) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });

      let pausedBy!: (pid: number) => void;
      const paused = new Promise<number>((resolve) => {
        pausedBy = resolve;
      });

      const writing = db.client.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;

          return write(
            pausingBefore(tx, pausedAt, async () => {
              pausedBy(pid);
              await released;
            }),
          );
        },
        { timeout: 20_000 },
      );
      // A write that fails or finishes before the pause rejects the race.
      const heldBy = await Promise.race([paused, writing.then(() => Promise.reject(new Error('never paused')))]);

      let settled: string | undefined;
      const deletion = db.client.user.delete({ where: { id: userId } }).then(
        () => (settled = 'it succeeded'),
        (error: unknown) => {
          settled = `it failed: ${String(error)}`;
          throw error;
        },
      );
      const outcomes = Promise.allSettled([writing, deletion]);

      try {
        await expectLockWaiter(barrier, { description: 'the account deletion', heldBy, settledEarly: () => settled });
      } finally {
        release();
      }

      const failures = (await outcomes).flatMap((outcome) =>
        outcome.status === 'rejected' ? [String(outcome.reason)] : [],
      );
      expect(failures).toEqual([]);
    });
  }

  describe('the platform', () => {
    it('puts a product with no platform named on Tabletop', async () => {
      const { id: tabletopId } = await tabletopPlatform(db.client);

      await expect(create()).resolves.toMatchObject({ platformId: tabletopId });
    });

    it('keeps a product with a null platform off every platform', async () => {
      await expect(create({ platformId: null })).resolves.toMatchObject({ platformId: null });
    });

    it('refuses a platform that doesn’t exist', async () => {
      await expect(create({ platformId: randomUUID() })).rejects.toMatchObject({ code: 'PRODUCT_PLATFORM_NOT_FOUND' });
      await expect(productCount()).resolves.toBe(0);
    });

    it('refuses a Plays link on a product with a null platform', async () => {
      const gameId = await arrangeGame();

      await expect(
        create({ platformId: null, links: [{ gameId, role: ProductGameRole.Plays }] }),
      ).rejects.toMatchObject({ code: 'PRODUCT_PLATFORM_REQUIRED' });
      await expect(productCount()).resolves.toBe(0);
    });

    it.each([ProductGameRole.Adds, ProductGameRole.Supports, ProductGameRole.Component])(
      'takes a %s link with a null platform',
      async (role) => {
        const gameId = await arrangeGame();

        const { id } = await create({ platformId: null, links: [{ gameId, role }] });

        await expect(linksOf(id)).resolves.toEqual([{ gameId, role }]);
      },
    );
  });

  describe('the links a product is made with', () => {
    it('refuses a link to a game that doesn’t exist or is deleted', async () => {
      const deletedId = await arrangeGame({ deletedAt: new Date() });

      for (const gameId of [randomUUID(), deletedId]) {
        await expect(create({ links: [{ gameId, role: ProductGameRole.Plays }] })).rejects.toMatchObject({
          code: 'PRODUCT_GAME_NOT_FOUND',
        });
      }

      await expect(productCount()).resolves.toBe(0);
    });

    // Even the same role twice: which of two roles was meant would be a guess.
    it.each([ProductGameRole.Plays, ProductGameRole.Adds])(
      'refuses two links to one game, the second as %s',
      async (second) => {
        const gameId = await arrangeGame();

        await expect(
          create({
            links: [
              { gameId, role: ProductGameRole.Plays },
              { gameId, role: second },
            ],
          }),
        ).rejects.toMatchObject({ code: 'PRODUCT_GAME_LINKED_TWICE' });
        await expect(productCount()).resolves.toBe(0);
      },
    );
  });

  describe('versions', () => {
    const arrangeLanguageTagIds = async () =>
      (await db.client.languageTag.findMany({ take: 2, orderBy: { tag: 'asc' }, select: { id: true } })).map(
        ({ id }) => id,
      );

    it('stores a version’s languages, a repeated one once', async () => {
      const [first, second] = await arrangeLanguageTagIds();
      const { id: parentId } = await create();

      const { id } = await addVersion(parentId, 'e2e version', [first, second, first]);

      const stored = await db.client.productLanguage.findMany({
        where: { productId: id },
        select: { languageTagId: true },
      });
      expect(stored.map(({ languageTagId }) => languageTagId).sort()).toEqual([first, second].sort());
    });

    it('refuses a version in a language that doesn’t exist', async () => {
      const [known] = await arrangeLanguageTagIds();
      const { id: parentId } = await create();

      await expect(addVersion(parentId, 'e2e version', [known, randomUUID()])).rejects.toMatchObject({
        code: 'PRODUCT_LANGUAGE_NOT_FOUND',
      });
      await expect(db.client.product.count({ where: { parentId } })).resolves.toBe(0);
    });

    it('gives a version its parent’s reach, creator and kind, and no platform or game type', async () => {
      const { id: parentId } = await create({
        gameType: GameType.TabletopRolePlayingGame,
        kind: ProductKind.Sealed,
        reach: Reach.Friends,
      });

      await expect(addVersion(parentId)).resolves.toMatchObject({
        createdById,
        gameType: null,
        kind: ProductKind.Sealed,
        parentId,
        platformId: null,
        reach: Reach.Friends,
      });
    });

    it('refuses a version of a version', async () => {
      const { id: parentId } = await create();
      const { id: versionId } = await addVersion(parentId);

      await expect(addVersion(versionId)).rejects.toMatchObject({ code: 'PRODUCT_VERSION_NOT_NESTABLE' });
      await expect(db.client.product.count({ where: { parentId: versionId } })).resolves.toBe(0);
    });

    it('refuses a version of a deleted or missing product', async () => {
      const { id: deletedId } = await create();
      await db.client.product.update({ where: { id: deletedId }, data: { deletedAt: new Date() } });

      for (const parentId of [deletedId, randomUUID()]) {
        await expect(addVersion(parentId)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
      }

      await expect(db.client.product.count({ where: { parentId: { not: null } } })).resolves.toBe(0);
    });
  });

  describe('changing links', () => {
    it('changes a link’s role instead of adding a second link', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await link(id, gameId, ProductGameRole.Adds);
      await link(id, gameId, ProductGameRole.Plays);

      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Plays }]);
    });

    // A caller's own check of a game, such as whether the actor may read it,
    // belongs to a new link only, and is run once the product is locked.
    it('runs the caller’s check for a new link only, and writes nothing when it refuses', async () => {
      const gameId = await arrangeGame();
      const { id: parentId } = await create();
      const { id: versionId } = await addVersion(parentId);
      const check = jest.fn().mockRejectedValue(new Error('refused'));
      const put = (productId: string) =>
        inTransaction((tx) => setProductGameLink(tx, productId, { gameId, role: ProductGameRole.Adds }, check));

      await expect(put(parentId)).rejects.toThrow('refused');
      await expect(linksOf(parentId)).resolves.toEqual([]);
      await expect(put(versionId)).rejects.toMatchObject({ code: 'PRODUCT_VERSION_HAS_NO_LINKS' });
      expect(check).toHaveBeenCalledTimes(1);

      await link(parentId, gameId, ProductGameRole.Supports);
      await put(parentId);

      expect(check).toHaveBeenCalledTimes(1);
      await expect(linksOf(parentId)).resolves.toEqual([{ gameId, role: ProductGameRole.Adds }]);
    });

    it('removes a link, and says whether there was one', async () => {
      const gameId = await arrangeGame();
      const { id } = await create({ links: [{ gameId, role: ProductGameRole.Adds }] });

      await expect(unlink(id, gameId)).resolves.toBe(true);
      await expect(unlink(id, gameId)).resolves.toBe(false);
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses a Plays link on a product with no platform', async () => {
      const [newGameId, linkedGameId] = [await arrangeGame(), await arrangeGame()];
      const { id } = await create({
        platformId: null,
        links: [{ gameId: linkedGameId, role: ProductGameRole.Adds }],
      });

      for (const gameId of [newGameId, linkedGameId]) {
        await expect(link(id, gameId, ProductGameRole.Plays)).rejects.toMatchObject({
          code: 'PRODUCT_PLATFORM_REQUIRED',
        });
      }

      await expect(linksOf(id)).resolves.toEqual([{ gameId: linkedGameId, role: ProductGameRole.Adds }]);
    });

    it('refuses to clear the platform while a Plays link stands, and clears it once the link is gone', async () => {
      const gameId = await arrangeGame();
      const { id, platformId } = await create({ links: [{ gameId, role: ProductGameRole.Plays }] });

      await expect(update(id, { platformId: null })).rejects.toMatchObject({ code: 'PRODUCT_PLATFORM_REQUIRED' });
      await expect(read(id)).resolves.toMatchObject({ platformId });

      await unlink(id, gameId);

      await expect(update(id, { platformId: null })).resolves.toMatchObject({ platformId: null });
    });

    it('refuses to add or remove a link on a version', async () => {
      const gameId = await arrangeGame();
      const { id: parentId } = await create();
      const { id } = await addVersion(parentId);

      await expect(link(id, gameId, ProductGameRole.Adds)).rejects.toMatchObject({
        code: 'PRODUCT_VERSION_HAS_NO_LINKS',
      });
      await expect(unlink(id, gameId)).rejects.toMatchObject({ code: 'PRODUCT_VERSION_HAS_NO_LINKS' });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses a link to a missing or deleted game', async () => {
      const deletedId = await arrangeGame({ deletedAt: new Date() });
      const { id } = await create();

      for (const gameId of [randomUUID(), deletedId]) {
        await expect(link(id, gameId, ProductGameRole.Adds)).rejects.toMatchObject({ code: 'PRODUCT_GAME_NOT_FOUND' });
      }

      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses any write to a deleted or missing product', async () => {
      const gameId = await arrangeGame();
      const { id: deletedId } = await create();
      await db.client.product.update({ where: { id: deletedId }, data: { deletedAt: new Date() } });

      for (const id of [deletedId, randomUUID()]) {
        await expect(link(id, gameId, ProductGameRole.Adds)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
        await expect(unlink(id, gameId)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
        await expect(update(id, { title: 'renamed' })).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
      }
    });
  });

  describe('updating a product', () => {
    it('refuses a move to a platform that doesn’t exist', async () => {
      const { id, platformId } = await create();

      await expect(update(id, { platformId: randomUUID() })).rejects.toMatchObject({
        code: 'PRODUCT_PLATFORM_NOT_FOUND',
      });
      await expect(read(id)).resolves.toMatchObject({ platformId });
    });

    it('leaves the platform alone when an update doesn’t name it', async () => {
      const { id: tabletopId } = await tabletopPlatform(db.client);
      const placed = await create();
      const unplaced = await create({ platformId: null });

      await expect(update(placed.id, { title: 'renamed' })).resolves.toMatchObject({
        platformId: tabletopId,
        title: 'renamed',
        updatedById: createdById,
      });
      // Not the create default: an update never moves a product onto Tabletop.
      await expect(update(unplaced.id, { title: 'renamed' })).resolves.toMatchObject({ platformId: null });
    });

    it('refuses a new kind, platform, game type or reach on a version', async () => {
      const { id: platformId } = await tabletopPlatform(db.client);
      const { id: parentId } = await create();
      const { id } = await addVersion(parentId);
      const before = await read(id);

      for (const changes of [
        { kind: ProductKind.Deck },
        { platformId },
        { gameType: GameType.BoardGame },
        { reach: Reach.Public },
      ]) {
        await expect(update(id, changes)).rejects.toMatchObject({ code: 'PRODUCT_VERSION_FOLLOWS_PARENT' });
      }

      await expect(read(id)).resolves.toEqual(before);
    });

    it('takes a version’s own facts, and the values it already has', async () => {
      const { id: parentId } = await create({ reach: Reach.Friends });
      const { id } = await addVersion(parentId);

      await expect(
        update(id, {
          gameType: null,
          kind: ProductKind.Book,
          platformId: null,
          reach: Reach.Friends,
          title: 'renamed',
        }),
      ).resolves.toMatchObject({ title: 'renamed' });
    });

    it('changes the reach and kind of every version with the product’s', async () => {
      const { id: parentId } = await create();
      const { id: first } = await addVersion(parentId);
      const { id: second } = await addVersion(parentId);
      const other = await create();

      await update(parentId, { kind: ProductKind.Deck, reach: Reach.Public });

      for (const id of [parentId, first, second]) {
        await expect(read(id)).resolves.toMatchObject({ kind: ProductKind.Deck, reach: Reach.Public });
      }

      await expect(read(other.id)).resolves.toMatchObject({ kind: ProductKind.Book, reach: Reach.Private });
    });

    it('leaves the versions untouched when the reach and kind named are the product’s own', async () => {
      const { id: parentId } = await create();
      const { id } = await addVersion(parentId);
      const before = await read(id);

      await update(parentId, { kind: ProductKind.Book, reach: Reach.Private, title: 'renamed' });

      await expect(read(id)).resolves.toEqual(before);
    });
  });

  // Each write takes the product's row lock, so the second one is judged
  // against what the first committed (#1571).
  describe('two writes at once', () => {
    it('refuses to clear the platform while a Plays link is being added', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await expect(
        behind(
          (tx) => setProductGameLink(tx, id, { gameId, role: ProductGameRole.Plays }),
          (tx) => updateProduct(tx, id, { platformId: null, updatedById: createdById }),
        ),
      ).rejects.toMatchObject({ code: 'PRODUCT_PLATFORM_REQUIRED' });
      await expect(read(id)).resolves.toMatchObject({ platformId: expect.any(String) });
    });

    it('refuses a Plays link while the platform is being cleared', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await expect(
        behind(
          (tx) => updateProduct(tx, id, { platformId: null, updatedById: createdById }),
          (tx) => setProductGameLink(tx, id, { gameId, role: ProductGameRole.Plays }),
        ),
      ).rejects.toMatchObject({ code: 'PRODUCT_PLATFORM_REQUIRED' });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('gives a version added during a reach change the new reach', async () => {
      const { id: parentId } = await create();

      await expect(
        behind(
          (tx) => updateProduct(tx, parentId, { reach: Reach.Public, updatedById: createdById }),
          (tx) => addProductVersion(tx, parentId, { title: 'e2e version' }),
        ),
      ).resolves.toMatchObject({ parentId, reach: Reach.Public });
    });

    it('gives a version the new reach when the change waits for it to be added', async () => {
      const { id: parentId } = await create();
      let versionId = '';

      await behind(
        async (tx) => {
          ({ id: versionId } = await addProductVersion(tx, parentId, { title: 'e2e version' }));
        },
        (tx) => updateProduct(tx, parentId, { reach: Reach.Public, updatedById: createdById }),
      );

      await expect(read(versionId)).resolves.toMatchObject({ reach: Reach.Public });
    });

    it('refuses a link to a product that is being deleted', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await expect(
        behind(
          (tx) => softDeleteProduct(tx, id, createdById),
          (tx) => setProductGameLink(tx, id, { gameId, role: ProductGameRole.Adds }),
        ),
      ).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('deletes a product only once a link being added to it is committed', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await behind(
        (tx) => setProductGameLink(tx, id, { gameId, role: ProductGameRole.Adds }),
        (tx) => softDeleteProduct(tx, id, createdById),
      );

      await expect(read(id)).resolves.toMatchObject({ deletedAt: expect.any(Date), updatedById: createdById });
      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Adds }]);
    });

    it('deletes a version added while the delete waited for the product', async () => {
      const { id: parentId } = await create();
      let versionId = '';

      await behind(
        async (tx) => {
          ({ id: versionId } = await addProductVersion(tx, parentId, { title: 'e2e version' }));
        },
        (tx) => softDeleteProduct(tx, parentId, createdById),
      );

      await expect(read(versionId)).resolves.toMatchObject({ deletedAt: expect.any(Date) });
    });

    // Games are hard-deleted, so the link's write locks the game it names.
    it('refuses a link to a game that is deleted while the link is being added', async () => {
      const gameId = await arrangeGame();
      const { id } = await create();

      await expect(
        behind(
          (tx) => tx.game.delete({ where: { id: gameId } }),
          (tx) => setProductGameLink(tx, id, { gameId, role: ProductGameRole.Adds }),
        ),
      ).rejects.toMatchObject({ code: 'PRODUCT_GAME_NOT_FOUND' });
    });
  });

  // Deleting an account locks the user's row, then sets the products naming
  // them to null. A write that held a product first and then referred to the
  // user would take the two the other way round (#228, #1571).
  describe('an account deleted during a write', () => {
    it('lets both finish when the creator is deleted while a version is added', async () => {
      const { id: parentId } = await create();

      await deletingAccountDuring(createdById, 'create', (tx) =>
        addProductVersion(tx, parentId, { title: 'e2e version' }),
      );

      await expect(db.client.product.findMany({ select: { createdById: true } })).resolves.toEqual([
        { createdById: null },
        { createdById: null },
      ]);
    });

    it('lets both finish when the creator is deleted while they edit the product', async () => {
      const { id } = await create();

      await deletingAccountDuring(createdById, 'update', (tx) =>
        updateProduct(tx, id, { title: 'e2e edited', updatedById: createdById }),
      );

      await expect(read(id)).resolves.toMatchObject({ createdById: null, title: 'e2e edited', updatedById: null });
    });

    it('lets both finish when the previous updater is deleted while the reach changes', async () => {
      const previousUpdaterId = await arrangeUser(db.client);
      const { id: parentId } = await create();
      const { id: versionId } = await addVersion(parentId);
      // The version first, so its row sits before the product's and the
      // deletion holds it by the time it waits for the product.
      for (const id of [versionId, parentId]) {
        await db.client.product.update({ where: { id }, data: { updatedById: previousUpdaterId } });
      }

      await deletingAccountDuring(previousUpdaterId, 'update', (tx) =>
        updateProduct(tx, parentId, { reach: Reach.Public, updatedById: createdById }),
      );

      for (const id of [parentId, versionId]) {
        await expect(read(id)).resolves.toMatchObject({ reach: Reach.Public, updatedById: createdById });
      }
    });

    it('lets both finish when a new updater is deleted while they edit the product', async () => {
      const updaterId = await arrangeUser(db.client);
      const { id } = await create();

      await deletingAccountDuring(updaterId, 'update', (tx) =>
        updateProduct(tx, id, { title: 'e2e edited', updatedById: updaterId }),
      );

      await expect(read(id)).resolves.toMatchObject({ createdById, title: 'e2e edited', updatedById: null });
    });
  });
});
