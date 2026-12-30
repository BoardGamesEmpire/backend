import type { Prisma } from '@bge/database';
import { AuthType, GameMedium, GameType, ProductGameRole, ProductKind, Reach } from '@bge/database';
import type { ImportedProduct, ImportedProductVersion } from '@bge/product';
import { addMissingProductGameLinks, importProduct, softDeleteProduct } from '@bge/product';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { arrangeUser } from '../database/play-fixtures';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { behind, deletingAccountDuring, whilePaused } from './concurrent-writes';

/**
 * What a product import writes (#1576), against Postgres: a new product and
 * its DataGateway link, a re-import over one that exists or was deleted, its
 * versions, and the links to games added once it is stored. The functions are
 * called directly, each in a transaction of its own, as the worker calls them.
 */
describe('writing imported products (#1576)', () => {
  let db: TestDatabase;
  let ownerId: string;
  let gatewayId: string;
  let tabletopId: string;

  beforeAll(() => {
    db = createTestDatabase();
  });

  beforeEach(async () => {
    ownerId = await arrangeUser(db.client);
    await db.client.user.update({ where: { id: ownerId }, data: { isServiceAccount: true } });
    ({ id: tabletopId } = await tabletopPlatform(db.client));
    ({ id: gatewayId } = await db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    await db.close();
  });

  const inTransaction = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    db.client.$transaction(run);

  const imported = (overrides: Partial<ImportedProduct> = {}): ImportedProduct => ({
    gatewayId,
    externalId: 'thing:1',
    ownerId,
    title: 'e2e product',
    kind: ProductKind.Book,
    gameType: null,
    platformId: tabletopId,
    gameLinks: [],
    designerIds: [],
    artistIds: [],
    publisherIds: [],
    versions: [],
    ...overrides,
  });

  const version = (externalId: string, overrides: Partial<ImportedProductVersion> = {}): ImportedProductVersion => ({
    externalId,
    title: `e2e ${externalId}`,
    languageTagIds: [],
    publisherIds: [],
    ...overrides,
  });

  const importOne = (overrides: Partial<ImportedProduct> = {}) =>
    inTransaction((tx) => importProduct(tx, imported(overrides)));

  const addLinks = (productId: string, links: { gameId: string; role: ProductGameRole }[]) =>
    inTransaction((tx) => addMissingProductGameLinks(tx, productId, links));

  const remove = (id: string, deletedById = ownerId) => inTransaction((tx) => softDeleteProduct(tx, id, deletedById));

  const read = (id: string) => db.client.product.findUniqueOrThrow({ where: { id } });

  const versionOf = async (externalId: string) =>
    (
      await db.client.productSource.findUniqueOrThrow({
        where: { gatewayId_externalId: { gatewayId, externalId } },
        select: { product: true },
      })
    ).product;

  const linksOf = (productId: string) =>
    db.client.productGame.findMany({
      where: { productId },
      select: { gameId: true, role: true },
      orderBy: { gameId: 'asc' },
    });

  const byGame = (links: { gameId: string; role: ProductGameRole }[]) =>
    [...links].sort((a, b) => a.gameId.localeCompare(b.gameId));

  const arrangeGame = async (data: Partial<Prisma.GameUncheckedCreateInput> = {}) =>
    (await db.client.game.create({ data: { title: 'e2e game', ...data }, select: { id: true } })).id;

  const arrangePublisher = async () =>
    (await db.client.publisher.create({ data: { name: `publisher-${randomUUID()}` }, select: { id: true } })).id;

  const arrangeDesigner = async () =>
    (await db.client.designer.create({ data: { name: `designer-${randomUUID()}` }, select: { id: true } })).id;

  const arrangeArtist = async () =>
    (await db.client.artist.create({ data: { name: `artist-${randomUUID()}` }, select: { id: true } })).id;

  const languageTagIds = async () =>
    (await db.client.languageTag.findMany({ take: 2, orderBy: { tag: 'asc' }, select: { id: true } })).map(
      ({ id }) => id,
    );

  describe('a product the server does not have', () => {
    it('imports a new product as Public, owned by the service account', async () => {
      const [publisherId, designerId, artistId] = [
        await arrangePublisher(),
        await arrangeDesigner(),
        await arrangeArtist(),
      ];

      const result = await importOne({
        sourceUrl: 'https://example.test/thing/1',
        subtitle: 'e2e subtitle',
        description: 'e2e **description**',
        image: 'https://example.test/image.png',
        thumbnail: 'https://example.test/thumbnail.png',
        publishYear: 2020,
        averageRating: 7.5,
        bayesRating: 7,
        ratingsCount: 12,
        gameType: GameType.TabletopRolePlayingGame,
        gameLinks: [
          { externalId: 'plays-1', role: ProductGameRole.Plays },
          { externalId: 'adds-1', role: ProductGameRole.Adds },
          { externalId: 'supports-1', role: ProductGameRole.Supports },
          { externalId: 'component-1', role: ProductGameRole.Component },
          { externalId: 'adds-2', role: ProductGameRole.Adds },
        ],
        publisherIds: [publisherId],
        designerIds: [designerId],
        artistIds: [artistId],
      });

      expect(result).toEqual({
        productId: expect.any(String),
        created: true,
        restored: false,
        skippedVersionIds: [],
      });
      await expect(read(result.productId)).resolves.toMatchObject({
        reach: Reach.Public,
        createdById: ownerId,
        title: 'e2e product',
        subtitle: 'e2e subtitle',
        description: 'e2e **description**',
        image: 'https://example.test/image.png',
        thumbnail: 'https://example.test/thumbnail.png',
        publishYear: 2020,
        averageRating: 7.5,
        bayesRating: 7,
        ratingsCount: 12,
        kind: ProductKind.Book,
        gameType: GameType.TabletopRolePlayingGame,
        platformId: tabletopId,
        parentId: null,
        deletedAt: null,
      });
      await expect(
        db.client.productSource.findUniqueOrThrow({
          where: { gatewayId_externalId: { gatewayId, externalId: 'thing:1' } },
        }),
      ).resolves.toMatchObject({
        productId: result.productId,
        sourceUrl: 'https://example.test/thing/1',
        playsExternalIds: ['plays-1'],
        addsExternalIds: ['adds-1', 'adds-2'],
        supportsExternalIds: ['supports-1'],
        componentExternalIds: ['component-1'],
      });
      await expect(
        db.client.product.findUniqueOrThrow({
          where: { id: result.productId },
          select: {
            publishers: { select: { publisherId: true } },
            designers: { select: { designerId: true } },
            artists: { select: { artistId: true } },
          },
        }),
      ).resolves.toEqual({
        publishers: [{ publisherId }],
        designers: [{ designerId }],
        artists: [{ artistId }],
      });
      // Linking is a step of its own, once the product is stored.
      await expect(linksOf(result.productId)).resolves.toEqual([]);
    });

    it('stores a new version’s publishers and languages on the first import', async () => {
      const [first, second] = await languageTagIds();
      const publisherId = await arrangePublisher();

      const { productId } = await importOne({
        kind: ProductKind.Sealed,
        versions: [
          version('version:1', {
            sourceUrl: 'https://example.test/version/1',
            format: 'PDF',
            isbn13: '9781234567897',
            isbn10: '123456789X',
            pageCount: 64,
            productCode: 'e2e-1',
            publishYear: 2021,
            languageTagIds: [first, second, first],
            publisherIds: [publisherId, publisherId],
          }),
        ],
      });

      const stored = await versionOf('version:1');
      expect(stored).toMatchObject({
        parentId: productId,
        createdById: ownerId,
        reach: Reach.Public,
        kind: ProductKind.Sealed,
        format: 'PDF',
        isbn13: '9781234567897',
        isbn10: '123456789X',
        pageCount: 64,
        productCode: 'e2e-1',
        publishYear: 2021,
      });
      await expect(
        db.client.product.findUniqueOrThrow({
          where: { id: stored.id },
          select: {
            languages: { select: { languageTagId: true } },
            publishers: { select: { publisherId: true } },
            sources: { select: { externalId: true, sourceUrl: true } },
          },
        }),
      ).resolves.toEqual({
        languages: expect.arrayContaining([{ languageTagId: first }, { languageTagId: second }]),
        publishers: [{ publisherId }],
        sources: [{ externalId: 'version:1', sourceUrl: 'https://example.test/version/1' }],
      });
    });

    // Two imports of one new product at once: the loser's insert of the
    // DataGateway link fails, and the caller runs its transaction again.
    it('leaves one product when two imports of it run at once', async () => {
      const write = (tx: Prisma.TransactionClient) => importProduct(tx, imported());

      await expect(behind(db.client, write, write)).rejects.toMatchObject({ code: 'P2002' });

      await expect(inTransaction(write)).resolves.toMatchObject({ created: false });
      await expect(db.client.product.count()).resolves.toBe(1);
      await expect(db.client.productSource.count()).resolves.toBe(1);
    });

    // Both insert the DataGateway link of each new version, so taken in the
    // order each list came in, the two would wait on each other.
    it('lets two products that share new versions, listed in opposite orders, take turns', async () => {
      const write = (externalId: string, versions: string[]) => (tx: Prisma.TransactionClient) =>
        importProduct(tx, imported({ externalId, versions: versions.map((id) => version(id)) }));

      // The first is paused holding one version, before it adds the other.
      const [first, second] = await whilePaused(
        db.client,
        { method: 'create', nth: 3 },
        write('thing:1', ['version:1', 'version:2']),
        {
          description: 'the second import',
          run: () => inTransaction(write('thing:2', ['version:2', 'version:1'])),
        },
      );

      expect(first).toMatchObject({ status: 'fulfilled' });
      // A unique violation, not a deadlock: the second met the first at one
      // version and held none of the others.
      expect(second).toMatchObject({ status: 'rejected', reason: { code: 'P2002' } });
      await expect(inTransaction(write('thing:2', ['version:2', 'version:1']))).resolves.toMatchObject({
        skippedVersionIds: ['version:1', 'version:2'],
      });
    });
  });

  describe('a product the server has', () => {
    it('updates a re-imported product and keeps one row', async () => {
      const [firstPublisher, secondPublisher] = [await arrangePublisher(), await arrangePublisher()];
      const designerId = await arrangeDesigner();
      const [english, french] = await languageTagIds();
      const gameId = await arrangeGame();
      const first = await importOne({
        publisherIds: [firstPublisher],
        designerIds: [designerId],
        gameLinks: [{ externalId: 'plays-1', role: ProductGameRole.Plays }],
        versions: [
          version('version:1', { publisherIds: [firstPublisher], languageTagIds: [english] }),
          version('version:2'),
        ],
      });
      await addLinks(first.productId, [{ gameId, role: ProductGameRole.Plays }]);

      const again = await importOne({
        sourceUrl: 'https://example.test/new',
        title: 'e2e renamed',
        subtitle: 'e2e new subtitle',
        description: 'e2e new description',
        publishYear: 2024,
        averageRating: 8,
        ratingsCount: 40,
        kind: ProductKind.Deck,
        publisherIds: [secondPublisher],
        designerIds: [designerId],
        gameLinks: [{ externalId: 'adds-1', role: ProductGameRole.Adds }],
        versions: [
          version('version:1', {
            title: 'e2e new version title',
            pageCount: 96,
            publisherIds: [secondPublisher],
            languageTagIds: [french],
          }),
        ],
      });

      expect(again).toEqual({ productId: first.productId, created: false, restored: false, skippedVersionIds: [] });
      await expect(db.client.product.count({ where: { parentId: null } })).resolves.toBe(1);
      await expect(read(first.productId)).resolves.toMatchObject({
        title: 'e2e renamed',
        subtitle: 'e2e new subtitle',
        description: 'e2e new description',
        publishYear: 2024,
        averageRating: 8,
        ratingsCount: 40,
        kind: ProductKind.Deck,
        reach: Reach.Public,
      });
      await expect(
        db.client.productSource.findUniqueOrThrow({
          where: { gatewayId_externalId: { gatewayId, externalId: 'thing:1' } },
        }),
      ).resolves.toMatchObject({
        sourceUrl: 'https://example.test/new',
        playsExternalIds: [],
        addsExternalIds: ['adds-1'],
      });

      // Credits are added to and never removed, and a version not sent is kept.
      const publisherIds = async (productId: string) =>
        (await db.client.productPublisher.findMany({ where: { productId }, select: { publisherId: true } }))
          .map(({ publisherId }) => publisherId)
          .sort();
      await expect(publisherIds(first.productId)).resolves.toEqual([firstPublisher, secondPublisher].sort());
      await expect(db.client.productDesigner.count({ where: { productId: first.productId } })).resolves.toBe(1);

      const updated = await versionOf('version:1');
      expect(updated).toMatchObject({ title: 'e2e new version title', pageCount: 96, kind: ProductKind.Deck });
      await expect(publisherIds(updated.id)).resolves.toEqual([firstPublisher, secondPublisher].sort());
      await expect(
        db.client.productLanguage.count({
          where: { productId: updated.id, languageTagId: { in: [english, french] } },
        }),
      ).resolves.toBe(2);
      await expect(versionOf('version:2')).resolves.toMatchObject({ kind: ProductKind.Deck, deletedAt: null });
      // The links stay as they are: adding them is a step of its own.
      await expect(linksOf(first.productId)).resolves.toEqual([{ gameId, role: ProductGameRole.Plays }]);
    });

    it('keeps a role someone corrected, and adds a link that is missing', async () => {
      const [linked, missing] = [await arrangeGame(), await arrangeGame()];
      const { productId } = await importOne();
      await expect(addLinks(productId, [{ gameId: linked, role: ProductGameRole.Supports }])).resolves.toEqual([
        linked,
      ]);

      await expect(
        addLinks(productId, [
          { gameId: linked, role: ProductGameRole.Adds },
          { gameId: missing, role: ProductGameRole.Plays },
        ]),
      ).resolves.toEqual([missing]);

      await expect(linksOf(productId)).resolves.toEqual(
        byGame([
          { gameId: linked, role: ProductGameRole.Supports },
          { gameId: missing, role: ProductGameRole.Plays },
        ]),
      );
    });

    it('fills a missing game type and leaves one that is set', async () => {
      const { productId } = await importOne();
      await expect(read(productId)).resolves.toMatchObject({ gameType: null });

      await importOne({ gameType: GameType.TabletopRolePlayingGame });
      await expect(read(productId)).resolves.toMatchObject({ gameType: GameType.TabletopRolePlayingGame });

      await importOne({ gameType: GameType.BoardGame });
      await expect(read(productId)).resolves.toMatchObject({ gameType: GameType.TabletopRolePlayingGame });

      await importOne({ gameType: null });
      await expect(read(productId)).resolves.toMatchObject({ gameType: GameType.TabletopRolePlayingGame });
    });

    it('leaves the platform when none is sent', async () => {
      const { productId } = await importOne();

      await importOne({ platformId: null });

      await expect(read(productId)).resolves.toMatchObject({ platformId: tabletopId });
    });

    it('places a product on the platform a later import names', async () => {
      const { productId } = await importOne({ platformId: null });

      await importOne();

      await expect(read(productId)).resolves.toMatchObject({ platformId: tabletopId });
    });

    // A version sent with its own product's external id finds the product.
    it('leaves the product alone when a version repeats its external ID', async () => {
      const repeated = [version('thing:1', { title: 'e2e version title', pageCount: 9 })];

      const first = await importOne({ versions: repeated });
      const again = await importOne({ versions: repeated });

      for (const result of [first, again]) {
        expect(result.skippedVersionIds).toEqual(['thing:1']);
      }

      await expect(read(first.productId)).resolves.toMatchObject({ title: 'e2e product', pageCount: null });
      await expect(db.client.product.count()).resolves.toBe(1);
    });

    it('never moves a version to another product', async () => {
      const first = await importOne({ versions: [version('version:1', { title: 'e2e original' })] });

      const second = await importOne({
        externalId: 'thing:2',
        versions: [version('version:1', { title: 'e2e stolen' }), version('version:2')],
      });

      expect(second.skippedVersionIds).toEqual(['version:1']);
      await expect(versionOf('version:1')).resolves.toMatchObject({
        parentId: first.productId,
        title: 'e2e original',
      });
      await expect(versionOf('version:2')).resolves.toMatchObject({ parentId: second.productId });
    });

    // A DataGateway link that names a version can't be imported as a product.
    it('refuses a product whose link points at a version', async () => {
      await importOne({ versions: [version('version:1')] });

      await expect(importOne({ externalId: 'version:1', title: 'e2e taken over' })).rejects.toMatchObject({
        code: 'PRODUCT_VERSION_NOT_NESTABLE',
      });
      await expect(versionOf('version:1')).resolves.toMatchObject({ title: 'e2e version:1' });
    });
  });

  describe('a deleted product', () => {
    it('brings a deleted product back with the versions deleted with it, and not one deleted earlier', async () => {
      const sent = [version('version:1'), version('version:2')];
      const { productId } = await importOne({ versions: sent });
      const { id: deletedEarlier } = await versionOf('version:1');
      await remove(deletedEarlier);
      // Two deletes in one millisecond would share their tombstone.
      await sleep(5);
      await remove(productId);

      const again = await importOne({
        versions: [version('version:1', { title: 'e2e rewritten' }), sent[1], version('version:3')],
      });

      expect(again).toEqual({ productId, created: false, restored: true, skippedVersionIds: [] });
      await expect(read(productId)).resolves.toMatchObject({ deletedAt: null });
      await expect(versionOf('version:1')).resolves.toMatchObject({
        deletedAt: expect.any(Date),
        title: 'e2e version:1',
      });
      await expect(versionOf('version:2')).resolves.toMatchObject({ deletedAt: null });
      await expect(versionOf('version:3')).resolves.toMatchObject({ deletedAt: null, parentId: productId });
    });

    // Bringing it back is news again. A plain re-import isn't.
    it('is unannounced once it is brought back, and stays announced when only re-imported', async () => {
      const { productId } = await importOne();
      const announcedAt = async () =>
        (await db.client.productSource.findFirstOrThrow({ where: { productId }, select: { announcedAt: true } }))
          .announcedAt;
      await expect(announcedAt()).resolves.toBeNull();
      const told = new Date('2026-12-30T12:00:00Z');
      await db.client.productSource.updateMany({ where: { productId }, data: { announcedAt: told } });

      await importOne();
      await expect(announcedAt()).resolves.toEqual(told);

      await remove(productId);
      await importOne();
      await expect(announcedAt()).resolves.toBeNull();
    });

    it('keeps a collection entry of a product that was deleted and imported again', async () => {
      const userId = await arrangeUser(db.client);
      const { productId } = await importOne();
      const { id: entryId } = await db.client.gameCollection.create({
        data: { userId, productId, medium: GameMedium.Physical },
        select: { id: true },
      });
      await remove(productId);

      await expect(importOne()).resolves.toMatchObject({ productId, restored: true });

      await expect(
        db.client.gameCollection.findUniqueOrThrow({
          where: { id: entryId },
          select: { product: { select: { id: true, deletedAt: true } } },
        }),
      ).resolves.toEqual({ product: { id: productId, deletedAt: null } });
    });
  });

  describe('adding missing links', () => {
    it('keeps the first role when two links name one game', async () => {
      const gameId = await arrangeGame();
      const { productId } = await importOne();

      await expect(
        addLinks(productId, [
          { gameId, role: ProductGameRole.Adds },
          { gameId, role: ProductGameRole.Plays },
        ]),
      ).resolves.toEqual([gameId]);
      await expect(linksOf(productId)).resolves.toEqual([{ gameId, role: ProductGameRole.Adds }]);
    });

    it('drops a link to a game that is missing or deleted', async () => {
      const [live, deleted] = [await arrangeGame(), await arrangeGame({ deletedAt: new Date() })];
      const { productId } = await importOne();

      await expect(
        addLinks(productId, [
          { gameId: randomUUID(), role: ProductGameRole.Adds },
          { gameId: deleted, role: ProductGameRole.Adds },
          { gameId: live, role: ProductGameRole.Adds },
        ]),
      ).resolves.toEqual([live]);
      await expect(linksOf(productId)).resolves.toEqual([{ gameId: live, role: ProductGameRole.Adds }]);
    });

    it('skips a Plays link on a product with no platform and links the others', async () => {
      const [plays, adds, supports] = [await arrangeGame(), await arrangeGame(), await arrangeGame()];
      const { productId } = await importOne({ platformId: null });

      await addLinks(productId, [
        { gameId: plays, role: ProductGameRole.Plays },
        { gameId: adds, role: ProductGameRole.Adds },
        { gameId: supports, role: ProductGameRole.Supports },
      ]);

      await expect(linksOf(productId)).resolves.toEqual(
        byGame([
          { gameId: adds, role: ProductGameRole.Adds },
          { gameId: supports, role: ProductGameRole.Supports },
        ]),
      );
    });

    it('refuses to link a version', async () => {
      const gameId = await arrangeGame();
      await importOne({ versions: [version('version:1')] });
      const { id } = await versionOf('version:1');

      await expect(addLinks(id, [{ gameId, role: ProductGameRole.Adds }])).rejects.toMatchObject({
        code: 'PRODUCT_VERSION_HAS_NO_LINKS',
      });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('links nothing to a product deleted since it was looked up, without failing', async () => {
      const gameId = await arrangeGame();
      const { productId } = await importOne();

      await expect(
        behind(
          db.client,
          (tx) => softDeleteProduct(tx, productId, ownerId),
          (tx) => addMissingProductGameLinks(tx, productId, [{ gameId, role: ProductGameRole.Adds }]),
        ),
      ).resolves.toEqual([]);
      await expect(addLinks(randomUUID(), [{ gameId, role: ProductGameRole.Adds }])).resolves.toEqual([]);
      await expect(linksOf(productId)).resolves.toEqual([]);
    });
  });

  // Deleting an account locks the user, then sets the products naming them to
  // null, so an import that holds a product holds those users first (#228).
  describe('an account deleted during an import', () => {
    it('restores a product while the user who deleted it deletes their account', async () => {
      const deleterId = await arrangeUser(db.client);
      // No version yet: one would name the deleter too, and have them locked.
      const { productId } = await importOne();
      await remove(productId, deleterId);

      // Paused once the product is locked and before anything is written.
      await deletingAccountDuring(db.client, deleterId, { method: 'updateMany' }, (tx) =>
        importProduct(tx, imported({ versions: [version('version:2')] })),
      );

      await expect(read(productId)).resolves.toMatchObject({ deletedAt: null, updatedById: null });
      await expect(versionOf('version:2')).resolves.toMatchObject({ parentId: productId });
    });

    // A version names its own last updater, and a re-import writes its row
    // twice when the kind changes. The second write checks that user again.
    it('re-imports a product while the user who last edited a version deletes their account', async () => {
      const editorId = await arrangeUser(db.client);
      const { productId } = await importOne({ versions: [version('version:1')] });
      const { id: versionId } = await versionOf('version:1');
      await db.client.product.update({ where: { id: versionId }, data: { updatedById: editorId } });

      // Paused between the two writes of the version's row.
      await deletingAccountDuring(db.client, editorId, { method: 'updateMany', nth: 2 }, (tx) =>
        importProduct(tx, imported({ kind: ProductKind.Deck, versions: [version('version:1')] })),
      );

      await expect(read(versionId)).resolves.toMatchObject({
        kind: ProductKind.Deck,
        parentId: productId,
        updatedById: null,
      });
    });
  });
});
