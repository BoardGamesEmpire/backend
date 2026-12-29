import type { Prisma } from '@bge/database';
import {
  ArtistRole,
  ContentType,
  DesignerRole,
  FriendshipStatus,
  GameType,
  ProductGameRole,
  ProductKind,
  PublisherRole,
  Reach,
  ResourceType,
} from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { arrangeExtendedNetwork, arrangeFriendship, befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { ProductWire } from './product-wire';
import { productResponseWireSchema } from './product-wire';

/**
 * `GET /products/:id` (#1571): who may read a product, what it shows of its
 * parent and of its links, and what it leaves out. Every row here is arranged
 * directly, so each case holds what it names whatever the write routes allow.
 *
 * Every denial is paired with a control on the same row, so it can't pass
 * because the row was unreadable to everyone or the route answered nothing.
 */
describe('reading a product (#1571)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PRODUCTS_PATH = '/api/products';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const get = (caller: Caller, id: string) => request(baseUrl).get(`${PRODUCTS_PATH}/${id}`).set(caller.headers);

  const readProduct = async (caller: Caller, id: string): Promise<ProductWire> =>
    productResponseWireSchema.parse((await get(caller, id).expect(200)).body).product;

  const arrangeProduct = async (data: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
    (
      await db.client.product.create({
        data: { title: 'e2e product', kind: ProductKind.Book, ...data },
        select: { id: true },
      })
    ).id;

  const arrangeGame = async (data: Partial<Prisma.GameUncheckedCreateInput> = {}) =>
    (await db.client.game.create({ data: { title: 'e2e game', ...data }, select: { id: true } })).id;

  const link = (productId: string, gameId: string, role: ProductGameRole = ProductGameRole.Plays) =>
    db.client.productGame.create({ data: { productId, gameId, role } });

  describe('who may read it', () => {
    it('serves a private product to its creator and to no other user, and to staff by id', async () => {
      const [serverOwner, admin, moderator, creator, other] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
        actors.user(),
      ]);
      const privateId = await arrangeProduct({ createdById: creator.user.id });
      const publicId = await arrangeProduct({ createdById: creator.user.id, reach: Reach.Public });

      await expect(readProduct(creator, privateId)).resolves.toMatchObject({ id: privateId, reach: Reach.Private });

      // The control: the other user reads the creator's Public product.
      await get(other, publicId).expect(200);
      await get(other, privateId).expect(403);

      for (const staff of [serverOwner, admin, moderator]) {
        await expect(readProduct(staff, privateId)).resolves.toMatchObject({ id: privateId });
      }
    });

    it('serves a product at each reach to the people that reach admits', async () => {
      const anonymous = await actors.anonymous();
      const [creator, friend, friendOfFriend, extended, blocked, stranger] = await Promise.all(
        Array.from({ length: 6 }, () => actors.user()),
      );
      await befriend(db.client, friend, creator);
      await befriend(db.client, friendOfFriend, friend);
      await arrangeExtendedNetwork(db.client, creator, friendOfFriend, 2);
      await arrangeExtendedNetwork(db.client, creator, extended, 3);
      await arrangeExtendedNetwork(db.client, creator, blocked, 3);
      await arrangeFriendship(db.client, creator, blocked, FriendshipStatus.Blocked);

      const viewers: ReadonlyArray<readonly [string, AuthenticatedActor]> = [
        ['creator', creator],
        ['friend', friend],
        ['friendOfFriend', friendOfFriend],
        ['extended', extended],
        ['blocked', blocked],
        ['stranger', stranger],
        ['anonymous', anonymous],
      ];
      const admitted: Record<Reach, readonly string[]> = {
        [Reach.Private]: ['creator'],
        [Reach.Friends]: ['creator', 'friend'],
        [Reach.FriendsOfFriends]: ['creator', 'friend', 'friendOfFriend'],
        [Reach.ExtendedNetwork]: ['creator', 'friend', 'friendOfFriend', 'extended'],
        [Reach.Public]: viewers.map(([name]) => name),
      };

      for (const reach of Object.values(Reach)) {
        const id = await arrangeProduct({ createdById: creator.user.id, reach });
        const statuses: Record<string, number> = {};
        for (const [name, viewer] of viewers) {
          statuses[name] = (await get(viewer, id)).status;
        }

        expect({ reach, statuses }).toEqual({
          reach,
          statuses: Object.fromEntries(viewers.map(([name]) => [name, admitted[reach].includes(name) ? 200 : 403])),
        });
      }
    });

    it('refuses a private product’s version to someone who can’t read the product', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const parentId = await arrangeProduct({ createdById: creator.user.id });
      const versionId = await arrangeProduct({ createdById: creator.user.id, parentId });

      await expect(readProduct(creator, versionId)).resolves.toMatchObject({ id: versionId, parentId });
      await get(other, versionId).expect(403);
    });

    it('answers 404 for a product that doesn’t exist', async () => {
      const creator = await actors.user();

      const response = await get(creator, randomUUID()).expect(404);
      expect(response.body).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    });

    it('answers 404 for a deleted product, staff included', async () => {
      const [admin, creator] = await Promise.all([actors.admin(), actors.user()]);
      const id = await arrangeProduct({ createdById: creator.user.id, reach: Reach.Public });
      await get(creator, id).expect(200);
      await get(admin, id).expect(200);

      await db.client.product.update({ where: { id }, data: { deletedAt: new Date() } });

      for (const actor of [creator, admin]) {
        const response = await get(actor, id).expect(404);
        expect(response.body).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
      }
    });

    it('answers 404 for a live version whose product is deleted, staff included', async () => {
      const [admin, creator] = await Promise.all([actors.admin(), actors.user()]);
      const parentId = await arrangeProduct({ createdById: creator.user.id, reach: Reach.Public });
      const id = await arrangeProduct({ createdById: creator.user.id, parentId, reach: Reach.Public });
      await get(creator, id).expect(200);
      await get(admin, id).expect(200);

      await db.client.product.update({ where: { id: parentId }, data: { deletedAt: new Date() } });

      for (const actor of [creator, admin]) {
        const response = await get(actor, id).expect(404);
        expect(response.body).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
      }
    });
  });

  describe('what it shows', () => {
    it('serves a product with its platform, languages and credits', async () => {
      const creator = await actors.user();
      const tabletop = await tabletopPlatform(db.client);
      const id = await arrangeProduct({
        averageRating: 7.5,
        createdById: creator.user.id,
        description: '**bold**',
        gameType: GameType.TabletopRolePlayingGame,
        platformId: tabletop.id,
        publishYear: 2024,
        ratingsCount: 3,
        subtitle: 'e2e subtitle',
      });
      const [first, second] = await db.client.languageTag.findMany({
        take: 2,
        orderBy: { tag: 'asc' },
        select: { id: true, tag: true, name: true, nativeName: true },
      });
      await db.client.productLanguage.createMany({
        data: [
          { productId: id, languageTagId: second.id },
          { productId: id, languageTagId: first.id },
        ],
      });
      const token = randomUUID().slice(0, 8);
      const publisher = await db.client.publisher.create({ data: { name: `publisher ${token}` } });
      const designer = await db.client.designer.create({ data: { name: `designer ${token}` } });
      const artist = await db.client.artist.create({ data: { name: `artist ${token}` } });
      await db.client.productPublisher.create({
        data: { productId: id, publisherId: publisher.id, role: PublisherRole.Reprint },
      });
      await db.client.productDesigner.create({
        data: { productId: id, designerId: designer.id, role: DesignerRole.Developer },
      });
      await db.client.productArtist.create({ data: { productId: id, artistId: artist.id, role: ArtistRole.Cover } });

      await expect(readProduct(creator, id)).resolves.toMatchObject({
        averageRating: 7.5,
        createdById: creator.user.id,
        description: '**bold**',
        gameType: GameType.TabletopRolePlayingGame,
        platform: { id: tabletop.id, platformType: tabletop.platformType },
        publishYear: 2024,
        ratingsCount: 3,
        subtitle: 'e2e subtitle',
        languages: [
          { tag: first.tag, name: first.name, nativeName: first.nativeName },
          { tag: second.tag, name: second.name, nativeName: second.nativeName },
        ],
        publishers: [{ role: PublisherRole.Reprint, publisher: { id: publisher.id, name: publisher.name } }],
        designers: [{ role: DesignerRole.Developer, designer: { id: designer.id, name: designer.name } }],
        artists: [{ role: ArtistRole.Cover, artist: { id: artist.id, name: artist.name } }],
      });
    });

    it('serves a version with its parent’s platform, game type and games', async () => {
      const creator = await actors.user();
      const tabletop = await tabletopPlatform(db.client);
      const gameId = await arrangeGame({ createdById: creator.user.id, gameType: GameType.TabletopRolePlayingGame });
      const parentId = await arrangeProduct({
        createdById: creator.user.id,
        gameType: GameType.TabletopRolePlayingGame,
        platformId: tabletop.id,
      });
      await link(parentId, gameId, ProductGameRole.Adds);
      const versionId = await arrangeProduct({ createdById: creator.user.id, parentId, format: 'PDF', pageCount: 32 });

      await expect(readProduct(creator, versionId)).resolves.toMatchObject({
        parentId,
        format: 'PDF',
        pageCount: 32,
        gameType: GameType.TabletopRolePlayingGame,
        platform: { id: tabletop.id },
        games: [{ role: ProductGameRole.Adds, game: { id: gameId } }],
        versions: [],
      });
    });

    it('lists versions by publish year with unknown years last, and games with one title by id', async () => {
      const creator = await actors.user();
      const parentId = await arrangeProduct({ createdById: creator.user.id });
      const version = (publishYear: number | null, id: string) =>
        arrangeProduct({ createdById: creator.user.id, parentId, publishYear, id });
      const unknown = await version(null, `a-${randomUUID()}`);
      const later = await version(2020, `b-${randomUUID()}`);
      const tiedSecond = await version(2001, `d-${randomUUID()}`);
      const tiedFirst = await version(2001, `c-${randomUUID()}`);

      const zebra = await arrangeGame({ createdById: creator.user.id, title: 'Zebra' });
      const secondSame = await arrangeGame({ createdById: creator.user.id, title: 'Same', id: `b-${randomUUID()}` });
      const firstSame = await arrangeGame({ createdById: creator.user.id, title: 'Same', id: `a-${randomUUID()}` });
      for (const gameId of [zebra, secondSame, firstSame]) {
        await link(parentId, gameId);
      }

      const product = await readProduct(creator, parentId);

      expect(product.versions.map(({ id }) => id)).toEqual([tiedFirst, tiedSecond, later, unknown]);
      expect(product.games.map(({ game }) => game.id)).toEqual([firstSame, secondSame, zebra]);
    });

    it('leaves out a linked game the reader can’t open, and shows it to that game’s creator', async () => {
      const [creator, gameOwner] = await Promise.all([actors.user(), actors.user()]);
      const productId = await arrangeProduct({ createdById: creator.user.id, reach: Reach.Public });
      const publicGameId = await arrangeGame({ createdById: gameOwner.user.id, reach: Reach.Public, title: 'A' });
      const privateGameId = await arrangeGame({
        createdById: gameOwner.user.id,
        reach: Reach.Private,
        title: 'B',
        contentType: ContentType.Accessory,
      });
      await link(productId, publicGameId);
      await link(productId, privateGameId, ProductGameRole.Supports);

      const gameIds = async (reader: AuthenticatedActor) =>
        (await readProduct(reader, productId)).games.map(({ game }) => game.id);

      await expect(gameIds(creator)).resolves.toEqual([publicGameId]);
      await expect(gameIds(gameOwner)).resolves.toEqual([publicGameId, privateGameId]);
    });

    it('gives a key with only read:product:public the product with no games', async () => {
      const creator = await actors.user();
      const productId = await arrangeProduct({ createdById: creator.user.id, reach: Reach.Public });
      const gameId = await arrangeGame({ createdById: creator.user.id, reach: Reach.Public });
      await link(productId, gameId);
      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['read:product:public'],
        resourceType: ResourceType.Product,
      });

      // The control: the owner's session lists the game.
      await expect(readProduct(creator, productId)).resolves.toMatchObject({ games: [{ game: { id: gameId } }] });
      await expect(readProduct(key, productId)).resolves.toMatchObject({ id: productId, games: [] });
    });

    it('leaves a deleted game out of the links', async () => {
      const [admin, creator] = await Promise.all([actors.admin(), actors.user()]);
      const productId = await arrangeProduct({ createdById: creator.user.id });
      const gameId = await arrangeGame({ createdById: creator.user.id });
      await link(productId, gameId);
      await expect(readProduct(admin, productId)).resolves.toMatchObject({ games: [{ game: { id: gameId } }] });

      await db.client.game.update({ where: { id: gameId }, data: { deletedAt: new Date() } });

      // Staff read games unconditioned, so the route's own liveness test is all
      // that hides it from them.
      await expect(readProduct(admin, productId)).resolves.toMatchObject({ games: [] });
    });

    it('keeps deleted versions off the list', async () => {
      const [admin, creator] = await Promise.all([actors.admin(), actors.user()]);
      const parentId = await arrangeProduct({ createdById: creator.user.id });
      const live = await arrangeProduct({ createdById: creator.user.id, parentId });
      await arrangeProduct({ createdById: creator.user.id, parentId, deletedAt: new Date() });

      for (const actor of [creator, admin]) {
        const { versions } = await readProduct(actor, parentId);
        expect(versions.map(({ id }) => id)).toEqual([live]);
      }
    });
  });
});
