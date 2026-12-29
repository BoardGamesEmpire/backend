import type { Prisma } from '@bge/database';
import { GameMedium, ProductGameRole, ProductKind, Reach, ResourceType } from '@bge/database';
import { addProductVersion, removeProductGameLink } from '@bge/product';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { arrangeProductEntry } from '../game-collection/game-collection-fixtures';
import {
  entryTarget,
  ownerRowCopies,
  publicRowCopies,
  readCollectionEnvelope,
} from '../game-collection/game-collection-wire';
import { findWishlist } from '../list/list-fixtures';
import { listEntriesEnvelope } from '../list/list-wire';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import { expectBackendsQueuedBehind, expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { ProductWire } from './product-wire';
import { productResponseWireSchema, productWriteResponseWireSchema } from './product-wire';

/**
 * Making, editing and deleting a product, and linking it to games (#1577),
 * over the real routes.
 */
describe('writing a product over its routes (#1577)', () => {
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

  /** A create body with a key of its own, so two of them are two creates. */
  const body = (fields: Record<string, unknown> = {}) => ({
    title: 'e2e dice tower',
    clientRequestId: randomUUID(),
    ...fields,
  });

  const create = (caller: Caller, payload: Record<string, unknown>) =>
    request(baseUrl).post(PRODUCTS_PATH).set(caller.headers).send(payload);

  const created = async (caller: Caller, payload: Record<string, unknown>): Promise<ProductWire> =>
    productWriteResponseWireSchema.parse((await create(caller, payload).expect(201)).body).product;

  const get = (caller: Caller, id: string) => request(baseUrl).get(`${PRODUCTS_PATH}/${id}`).set(caller.headers);

  const readProduct = async (caller: Caller, id: string): Promise<ProductWire> =>
    productResponseWireSchema.parse((await get(caller, id).expect(200)).body).product;

  const arrangeGame = async (data: Partial<Prisma.GameUncheckedCreateInput> = {}) =>
    (await db.client.game.create({ data: { title: 'e2e game', ...data }, select: { id: true } })).id;

  const rowsOf = (creator: AuthenticatedActor) =>
    db.client.product.findMany({ where: { createdById: creator.user.id }, select: { id: true } });

  const deleteRow = (id: string) => db.client.product.update({ where: { id }, data: { deletedAt: new Date() } });

  const patch = (caller: Caller, id: string, payload: Record<string, unknown>) =>
    request(baseUrl).patch(`${PRODUCTS_PATH}/${id}`).set(caller.headers).send(payload);

  const patched = async (caller: Caller, id: string, payload: Record<string, unknown>): Promise<ProductWire> =>
    productWriteResponseWireSchema.parse((await patch(caller, id, payload).expect(200)).body).product;

  const remove = (caller: Caller, id: string) => request(baseUrl).delete(`${PRODUCTS_PATH}/${id}`).set(caller.headers);

  const rowOf = (id: string) => db.client.product.findUniqueOrThrow({ where: { id } });

  /** A version, which no route makes, written as `@bge/product` writes one. */
  const arrangeVersion = async (parentId: string) =>
    (await db.client.$transaction((tx) => addProductVersion(tx, parentId, { title: 'e2e version' }))).id;

  describe('POST /products', () => {
    it('makes a Private accessory on Tabletop, which its creator can add to their collection', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const tabletop = await tabletopPlatform(db.client);

      const product = await created(creator, body({ kind: ProductKind.Accessory }));

      expect(product).toMatchObject({
        createdById: creator.user.id,
        games: [],
        kind: ProductKind.Accessory,
        platform: { id: tabletop.id },
        reach: Reach.Private,
        title: 'e2e dice tower',
        versions: [],
      });
      await expect(readProduct(creator, product.id)).resolves.toEqual(product);

      const refused = await get(other, product.id).expect(403);
      expect(JSON.stringify(refused.body)).not.toContain('e2e dice tower');

      const added = await request(baseUrl)
        .post('/api/game-collections')
        .set(creator.headers)
        .send({ medium: GameMedium.Physical, productId: product.id })
        .expect(201);
      const entry = readCollectionEnvelope(added, 'POST /api/game-collections').collection;
      expect(entryTarget(entry, 'the add’s answer')).toMatchObject({ productId: product.id });
    });

    it('takes every field a user names', async () => {
      const [creator, author] = await Promise.all([actors.user(), actors.user()]);
      const platform = await db.client.platform.create({
        data: { name: `e2e ${randomUUID()}`, slug: `e2e-${randomUUID()}`, platformType: 'Other' },
      });
      const gameId = await arrangeGame({ createdById: author.user.id, reach: Reach.Public });
      const fields = {
        description: '**bold**',
        gameType: 'TabletopRolePlayingGame',
        image: 'https://example.com/image.png',
        kind: ProductKind.Book,
        publishYear: 2024,
        reach: Reach.Friends,
        subtitle: 'e2e subtitle',
        thumbnail: 'https://example.com/thumbnail.png',
      };

      const product = await created(
        creator,
        body({
          ...fields,
          games: [{ gameId, role: ProductGameRole.Plays }],
          platformId: platform.id,
          title: '  padded  ',
        }),
      );

      expect(product).toMatchObject({
        ...fields,
        games: [{ role: ProductGameRole.Plays, game: { id: gameId } }],
        platform: { id: platform.id },
        title: 'padded',
      });
    });

    it('makes a product on no platform when platformId is null, which a Plays link refuses', async () => {
      const creator = await actors.user();
      const gameId = await arrangeGame({ createdById: creator.user.id });

      await expect(created(creator, body({ platformId: null }))).resolves.toMatchObject({ platform: null });

      expectErrorEnvelope(
        await create(creator, body({ platformId: null, games: [{ gameId, role: ProductGameRole.Plays }] })),
        { status: 400, code: 'PRODUCT_PLATFORM_REQUIRED' },
      );
      await expect(rowsOf(creator)).resolves.toHaveLength(1);
    });

    it('refuses a create with no key, and one whose key is blank', async () => {
      const creator = await actors.user();

      for (const payload of [{ title: 'e2e' }, { title: 'e2e', clientRequestId: '  ' }]) {
        const response = await create(creator, payload);

        // The validation pipe's refusal names no code; #1862 covers that.
        expectErrorEnvelope(response, { status: 400, code: null });
        expect(JSON.stringify(response.body.message)).toContain('clientRequestId');
      }

      await expect(rowsOf(creator)).resolves.toEqual([]);
    });

    // Also after the product is deleted, and after a linked game is no longer
    // readable: the retry's answer is the original create's.
    it('answers a repeat of a key with the product the key made, whatever has happened since', async () => {
      const [creator, author] = await Promise.all([actors.user(), actors.user()]);
      const gameId = await arrangeGame({ createdById: author.user.id, reach: Reach.Public });
      const payload = body({ games: [{ gameId, role: ProductGameRole.Adds }] });
      const first = await created(creator, payload);

      await expect(created(creator, { ...payload, title: 'another title', games: [] })).resolves.toEqual(first);

      await db.client.game.update({ where: { id: gameId }, data: { reach: Reach.Private } });
      await expect(created(creator, payload)).resolves.toEqual({ ...first, games: [] });

      await deleteRow(first.id);
      await expect(created(creator, payload)).resolves.toMatchObject({ id: first.id, title: first.title });
      await expect(rowsOf(creator)).resolves.toEqual([{ id: first.id }]);
    });

    // The barrier holds the creator's user row, which a create locks after it
    // has looked its key up and before it inserts. Both are queued there, so
    // neither found a product and one insert must trip over the other's.
    it('makes one product for two creates with one key at once', async () => {
      const creator = await actors.user();
      const payload = body();

      const [first, second] = await withBarrier(async (barrier) => {
        await barrier.holder.begin();
        await barrier.holder.query('SELECT "id" FROM "users" WHERE "id" = $1 FOR UPDATE', [creator.user.id]);
        // `Promise.all` sends both without waiting for either answer.
        const both = Promise.all([created(creator, payload), created(creator, payload)]);
        both.catch(() => undefined);

        const queued = await expectBackendsQueuedBehind(barrier, {
          count: 2,
          description: 'the two creates',
          heldBy: barrier.holder.pid,
          timeoutMs: 10_000,
        });
        expect(queued.map(({ query }) => query)).toEqual([
          expect.stringContaining('FOR KEY SHARE'),
          expect.stringContaining('FOR KEY SHARE'),
        ]);
        await barrier.holder.commit();

        return both;
      });

      expect(second.id).toBe(first.id);
      await expect(rowsOf(creator)).resolves.toEqual([{ id: first.id }]);
    });

    it('gives another user with the same key a product of their own', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const payload = body();

      const mine = await created(creator, payload);
      const theirs = await created(other, payload);

      expect(theirs.id).not.toBe(mine.id);
      expect(theirs.createdById).toBe(other.user.id);
    });

    it('answers a link to a missing, deleted or unreadable game alike, and makes no product', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const readable = await arrangeGame({ createdById: creator.user.id });
      const hidden = await arrangeGame({ createdById: other.user.id, reach: Reach.Private });
      const deleted = await arrangeGame({ createdById: creator.user.id, deletedAt: new Date() });

      const messages = new Set<string>();
      for (const gameId of [randomUUID(), hidden, deleted]) {
        const response = await create(
          creator,
          body({
            games: [
              { gameId: readable, role: ProductGameRole.Plays },
              { gameId, role: ProductGameRole.Adds },
            ],
          }),
        );

        expectErrorEnvelope(response, { status: 404, code: 'PRODUCT_GAME_NOT_FOUND' });
        expect(response.body.message).toContain(gameId);
        messages.add(String(response.body.message).replace(gameId, ''));
      }

      expect(messages.size).toBe(1);
      await expect(rowsOf(creator)).resolves.toEqual([]);
    });

    it.each<[string, Record<string, unknown>]>([
      ['a null kind', { kind: null }],
      ['a null reach', { reach: null }],
      ['a numeric title', { title: 5 }],
      ['a blank title', { title: '   ' }],
      ['a title of 501 characters', { title: 't'.repeat(501) }],
      ['a numeric subtitle', { subtitle: 5 }],
      ['a null character in the title', { title: 'a\u0000b' }],
      ['a null character in the description', { description: 'a\u0000b' }],
      ['a link with no role', { games: [{ gameId: 'g' }] }],
      ['a link that is a list', { games: [[]] }],
      ['null games', { games: null }],
      ['101 links', { games: Array.from({ length: 101 }, (_, i) => ({ gameId: `g${i}`, role: 'Adds' })) }],
    ])('refuses %s with 400', async (_case, fields) => {
      const creator = await actors.user();

      expectErrorEnvelope(await create(creator, body(fields)), { status: 400, code: null });
      await expect(rowsOf(creator)).resolves.toEqual([]);
    });

    it('refuses two links to one game', async () => {
      const creator = await actors.user();
      const gameId = await arrangeGame({ createdById: creator.user.id });
      const link = { gameId, role: ProductGameRole.Adds };

      expectErrorEnvelope(await create(creator, body({ games: [link, link] })), {
        status: 400,
        code: 'PRODUCT_GAME_LINKED_TWICE',
      });
    });

    it('takes a description of 20,000 characters and refuses one more', async () => {
      const creator = await actors.user();

      await created(creator, body({ description: 'd'.repeat(20_000) }));
      expectErrorEnvelope(await create(creator, body({ description: 'd'.repeat(20_001) })), {
        status: 400,
        code: 'PRODUCT_DESCRIPTION_TOO_LONG',
      });
      await expect(rowsOf(creator)).resolves.toHaveLength(1);
    });

    it('removes raw HTML from the description', async () => {
      const creator = await actors.user();

      const { description } = await created(creator, body({ description: 'Kept <script>alert(1)</script> text' }));

      expect(description).toContain('Kept');
      expect(description).not.toContain('<script');
    });

    it('refuses an anonymous user and an API key without create:product', async () => {
      const [creator, anonymous] = await Promise.all([actors.user(), actors.anonymous()]);
      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['read:product'],
        resourceType: ResourceType.Product,
      });

      for (const caller of [anonymous, key]) {
        await create(caller, body()).expect(403);
      }

      await expect(db.client.product.count()).resolves.toBe(0);
    });

    it('answers a key holding create:product and no read its product, and lets it link no game', async () => {
      const creator = await actors.user();
      const gameId = await arrangeGame({ createdById: creator.user.id, reach: Reach.Public });
      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['create:product'],
        resourceType: ResourceType.Product,
      });

      await expect(created(key, body())).resolves.toMatchObject({ title: 'e2e dice tower' });

      // It may read no game, so a game its owner can read is not found to it.
      expectErrorEnvelope(await create(key, body({ games: [{ gameId, role: ProductGameRole.Adds }] })), {
        status: 404,
        code: 'PRODUCT_GAME_NOT_FOUND',
      });
      await expect(rowsOf(creator)).resolves.toHaveLength(1);
    });
  });

  describe('PATCH /products/:id', () => {
    it('changes each field the creator sends, and clears a nullable one sent as null', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const platform = await db.client.platform.create({
        data: { name: `e2e ${randomUUID()}`, slug: `e2e-${randomUUID()}`, platformType: 'Other' },
      });
      const fields = {
        description: '**bold**',
        gameType: 'BoardGame',
        image: 'https://example.com/image.png',
        kind: ProductKind.Deck,
        publishYear: 2001,
        reach: Reach.Friends,
        subtitle: 'e2e subtitle',
        thumbnail: 'https://example.com/thumbnail.png',
        title: 'renamed',
      };

      await expect(patched(creator, id, { ...fields, platformId: platform.id })).resolves.toMatchObject({
        ...fields,
        platform: { id: platform.id },
      });
      await expect(rowOf(id)).resolves.toMatchObject({ updatedById: creator.user.id });

      const cleared = {
        description: null,
        gameType: null,
        image: null,
        publishYear: null,
        subtitle: null,
        thumbnail: null,
      };
      await expect(patched(creator, id, { ...cleared, platformId: null })).resolves.toMatchObject({
        ...cleared,
        kind: ProductKind.Deck,
        platform: null,
        reach: Reach.Friends,
        title: 'renamed',
      });
    });

    it('removes raw HTML from a new description', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());

      const { description } = await patched(creator, id, { description: 'Kept <script>alert(1)</script>' });

      expect(description).toContain('Kept');
      expect(description).not.toContain('<script');
    });

    it.each<[string, Record<string, unknown>]>([
      ['an empty body', {}],
      ['a null title', { title: null }],
      ['a null kind', { kind: null }],
      ['a null reach', { reach: null }],
      ['a numeric title', { title: 5 }],
      ['a list of games', { games: [] }],
      ['a new key', { clientRequestId: 'another' }],
    ])('refuses %s with 400 and changes nothing', async (_case, payload) => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const before = await rowOf(id);

      expectErrorEnvelope(await patch(creator, id, payload), { status: 400, code: null });
      await expect(rowOf(id)).resolves.toEqual(before);
    });

    it('writes a new reach and kind to the versions, and refuses either on a version', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const versionId = await arrangeVersion(id);

      await patched(creator, id, { kind: ProductKind.Deck, reach: Reach.Public });
      await expect(rowOf(versionId)).resolves.toMatchObject({ kind: ProductKind.Deck, reach: Reach.Public });

      for (const payload of [{ kind: ProductKind.Book }, { reach: Reach.Private }]) {
        expectErrorEnvelope(await patch(creator, versionId, payload), {
          status: 400,
          code: 'PRODUCT_VERSION_FOLLOWS_PARENT',
        });
      }

      await expect(patched(creator, versionId, { title: 'renamed' })).resolves.toMatchObject({
        reach: Reach.Public,
        title: 'renamed',
      });
    });

    // An import may store a description longer than a user may write, and a
    // client that sends back what it read must not be refused.
    it('takes a description longer than the cap sent back unchanged, and refuses a new one', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const long = 'd'.repeat(20_001);
      await db.client.product.update({ where: { id }, data: { description: long } });

      await expect(patched(creator, id, { description: long, title: 'renamed' })).resolves.toMatchObject({
        description: long,
        title: 'renamed',
      });
      expectErrorEnvelope(await patch(creator, id, { description: `${long}d` }), {
        status: 400,
        code: 'PRODUCT_DESCRIPTION_TOO_LONG',
      });
    });

    it('refuses to clear the platform while a Plays link stands, and changes nothing', async () => {
      const creator = await actors.user();
      const gameId = await arrangeGame({ createdById: creator.user.id });
      const { id } = await created(creator, body({ games: [{ gameId, role: ProductGameRole.Plays }] }));
      const before = await rowOf(id);

      expectErrorEnvelope(await patch(creator, id, { platformId: null, title: 'renamed' }), {
        status: 400,
        code: 'PRODUCT_PLATFORM_REQUIRED',
      });
      await expect(rowOf(id)).resolves.toEqual(before);
    });
  });

  describe('DELETE /products/:id', () => {
    it('deletes the product and its versions for everyone, once', async () => {
      const [creator, admin] = await Promise.all([actors.user(), actors.admin()]);
      const { id } = await created(creator, body({ reach: Reach.Public }));
      const versionId = await arrangeVersion(id);

      const response = await remove(creator, id).expect(200);
      expect(productWriteResponseWireSchema.parse(response.body).product).toMatchObject({ id, versions: [] });

      for (const caller of [creator, admin]) {
        for (const productId of [id, versionId]) {
          expectErrorEnvelope(await get(caller, productId), { status: 404, code: 'PRODUCT_NOT_FOUND' });
        }
      }

      for (const productId of [id, versionId]) {
        await expect(rowOf(productId)).resolves.toMatchObject({
          deletedAt: expect.any(Date),
          updatedById: creator.user.id,
        });
      }

      expectErrorEnvelope(await remove(creator, id), { status: 404, code: 'PRODUCT_NOT_FOUND' });
      expectErrorEnvelope(await patch(creator, id, { title: 'renamed' }), { status: 404, code: 'PRODUCT_NOT_FOUND' });
    });

    it('deletes one version and leaves the product and its other versions', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const [gone, kept] = [await arrangeVersion(id), await arrangeVersion(id)];

      await remove(creator, gone).expect(200);

      const product = await readProduct(creator, id);
      expect(product.versions.map((version) => version.id)).toEqual([kept]);
    });

    it('leaves the rows of those who own or listed it, showing it to them and to no one else', async () => {
      const [creator, holder, reader] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      const { id: productId, title } = await created(creator, body({ reach: Reach.Public }));
      const versionId = await arrangeVersion(productId);
      const entryId = await arrangeProductEntry(db.client, holder.user.id, {
        productId,
        reach: Reach.Public,
        versionId,
      });
      const { id: listId } = await findWishlist(db.client, holder.user.id);
      await db.client.list.update({ where: { id: listId }, data: { reach: Reach.Public } });
      await db.client.listEntry.create({ data: { listId, productId } });

      const entryOf = async (caller: AuthenticatedActor) =>
        readCollectionEnvelope(
          await request(baseUrl).get(`/api/game-collections/${entryId}`).set(caller.headers).expect(200),
          'GET /api/game-collections/:id',
        ).collection;
      const listedOf = async (caller: AuthenticatedActor) =>
        listEntriesEnvelope(
          await request(baseUrl).get(`/api/lists/${listId}/entries`).set(caller.headers).expect(200),
          'GET /api/lists/:listId/entries',
        ).entries;

      // The control: before the delete the reader sees it on both rows.
      expect(entryTarget(await entryOf(reader), 'the reader’s read')).toMatchObject({ product: { title } });
      await expect(listedOf(reader)).resolves.toMatchObject([{ product: { title } }]);

      await remove(creator, productId).expect(200);

      const own = await entryOf(holder);
      expect(entryTarget(own, 'the owner’s read')).toMatchObject({ product: { id: productId, title }, productId });
      expect(ownerRowCopies(own, 'the owner’s read')).toMatchObject([{ productVersion: { id: versionId } }]);
      await expect(listedOf(holder)).resolves.toMatchObject([{ product: { id: productId, title }, productId }]);

      const seen = await entryOf(reader);
      expect(entryTarget(seen, 'the reader’s read')).toMatchObject({ product: null, productId: null });
      expect(publicRowCopies(seen, 'the reader’s read')).toMatchObject([{ productVersion: null }]);
      await expect(listedOf(reader)).resolves.toMatchObject([{ entity: 'product', product: null, productId: null }]);
    });
  });

  // Each write reads the product under the action's own conditions before it
  // writes, so the refusal names that action.
  describe('who may change it', () => {
    it('refuses another user with the message for what they tried, and changes nothing', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const { id } = await created(creator, body({ reach: Reach.Public }));
      const before = await rowOf(id);

      // The control: they can read it.
      await get(other, id).expect(200);

      const update = await patch(other, id, { title: 'theirs' }).expect(403);
      expect(update.body.message).toBe("You don't have permission to update this resource.");

      const deletion = await remove(other, id).expect(403);
      expect(deletion.body.message).toBe("You don't have permission to delete this resource.");

      await expect(rowOf(id)).resolves.toEqual(before);
    });

    it('answers 404 for a product that doesn’t exist', async () => {
      const creator = await actors.user();

      for (const refused of [patch(creator, randomUUID(), { title: 'renamed' }), remove(creator, randomUUID())]) {
        expectErrorEnvelope(await refused, { status: 404, code: 'PRODUCT_NOT_FOUND' });
      }
    });

    it('refuses an API key that may only read products', async () => {
      const creator = await actors.user();
      const { id } = await created(creator, body());
      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['read:product'],
        resourceType: ResourceType.Product,
      });

      await patch(key, id, { title: 'renamed' }).expect(403);
      await remove(key, id).expect(403);
      await expect(rowOf(id)).resolves.toMatchObject({ deletedAt: null, title: 'e2e dice tower' });
    });
  });

  describe('links to games', () => {
    const linkPath = (id: string, gameId: string) => `${PRODUCTS_PATH}/${id}/games/${gameId}`;
    const put = (caller: Caller, id: string, gameId: string, payload: Record<string, unknown>) =>
      request(baseUrl).put(linkPath(id, gameId)).set(caller.headers).send(payload);
    const unput = (caller: Caller, id: string, gameId: string) =>
      request(baseUrl).delete(linkPath(id, gameId)).set(caller.headers);

    const gamesAfter = async (response: request.Test) =>
      productWriteResponseWireSchema
        .parse((await response.expect(200)).body)
        .product.games.map(({ game, role }) => ({ gameId: game.id, role }));

    const linksOf = (productId: string) =>
      db.client.productGame.findMany({ where: { productId }, select: { gameId: true, role: true } });

    const goPrivate = (gameId: string) =>
      db.client.game.update({ where: { id: gameId }, data: { reach: Reach.Private } });

    /** A product of a fresh creator's, and a Public game of another user's. */
    const arrange = async (fields: Record<string, unknown> = {}) => {
      const [creator, author] = await Promise.all([actors.user(), actors.user()]);
      const { id } = await created(creator, body(fields));
      const gameId = await arrangeGame({ createdById: author.user.id, reach: Reach.Public });

      return { creator, gameId, id };
    };

    it('adds a link, changes its role when put again, and removes it once', async () => {
      const { creator, gameId, id } = await arrange();

      await expect(gamesAfter(put(creator, id, gameId, { role: ProductGameRole.Adds }))).resolves.toEqual([
        { gameId, role: ProductGameRole.Adds },
      ]);
      await expect(gamesAfter(put(creator, id, gameId, { role: ProductGameRole.Plays }))).resolves.toEqual([
        { gameId, role: ProductGameRole.Plays },
      ]);
      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Plays }]);

      await expect(gamesAfter(unput(creator, id, gameId))).resolves.toEqual([]);
      expectErrorEnvelope(await unput(creator, id, gameId), { status: 404, code: 'PRODUCT_GAME_NOT_FOUND' });
    });

    it.each<[string, Record<string, unknown>]>([
      ['no role', {}],
      ['a null role', { role: null }],
      ['an unknown role', { role: 'Owns' }],
      ['a game in the body', { role: 'Adds', gameId: 'another' }],
    ])('refuses %s with 400', async (_case, payload) => {
      const { creator, gameId, id } = await arrange();

      expectErrorEnvelope(await put(creator, id, gameId, payload), { status: 400, code: null });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses a Plays link on a product with no platform', async () => {
      const { creator, gameId, id } = await arrange({ platformId: null });

      expectErrorEnvelope(await put(creator, id, gameId, { role: ProductGameRole.Plays }), {
        status: 400,
        code: 'PRODUCT_PLATFORM_REQUIRED',
      });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses to add or remove a link on a version', async () => {
      const { creator, gameId, id } = await arrange();
      const versionId = await arrangeVersion(id);

      for (const refused of [
        put(creator, versionId, gameId, { role: ProductGameRole.Adds }),
        unput(creator, versionId, gameId),
      ]) {
        expectErrorEnvelope(await refused, { status: 400, code: 'PRODUCT_VERSION_HAS_NO_LINKS' });
      }

      // Also for a game the actor can't read: the version is refused first.
      await goPrivate(gameId);
      expectErrorEnvelope(await put(creator, versionId, gameId, { role: ProductGameRole.Adds }), {
        status: 400,
        code: 'PRODUCT_VERSION_HAS_NO_LINKS',
      });

      await expect(linksOf(versionId)).resolves.toEqual([]);
    });

    it('refuses a new link to a game that is missing, deleted or not the actor’s to read', async () => {
      const { creator, gameId: hidden, id } = await arrange();
      await goPrivate(hidden);
      const deleted = await arrangeGame({ createdById: creator.user.id, deletedAt: new Date() });

      for (const gameId of [randomUUID(), hidden, deleted]) {
        expectErrorEnvelope(await put(creator, id, gameId, { role: ProductGameRole.Adds }), {
          status: 404,
          code: 'PRODUCT_GAME_NOT_FOUND',
        });
      }

      await expect(linksOf(id)).resolves.toEqual([]);
    });

    // The link was made while the game could be read, and the product's
    // creator must still be able to correct it.
    it('changes the role of, and removes, a link to a game the actor can no longer read', async () => {
      const { creator, gameId, id } = await arrange();
      await put(creator, id, gameId, { role: ProductGameRole.Adds }).expect(200);
      await goPrivate(gameId);

      // The answer leaves out the game the creator can't read.
      await expect(gamesAfter(put(creator, id, gameId, { role: ProductGameRole.Supports }))).resolves.toEqual([]);
      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Supports }]);

      await unput(creator, id, gameId).expect(200);
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('refuses a new role for a link to a deleted game, and still removes the link', async () => {
      const { creator, gameId, id } = await arrange();
      await put(creator, id, gameId, { role: ProductGameRole.Adds }).expect(200);
      await db.client.game.update({ where: { id: gameId }, data: { deletedAt: new Date() } });

      expectErrorEnvelope(await put(creator, id, gameId, { role: ProductGameRole.Supports }), {
        status: 404,
        code: 'PRODUCT_GAME_NOT_FOUND',
      });
      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Adds }]);

      await unput(creator, id, gameId).expect(200);
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    // Looked up before the product is locked, the link would still be there,
    // the read check would be skipped, and the put would make it anew.
    it('checks the game again when the link is removed while the put waits', async () => {
      const { creator, gameId, id } = await arrange();
      await put(creator, id, gameId, { role: ProductGameRole.Adds }).expect(200);
      await goPrivate(gameId);

      const response = await withBarrier(async (barrier) => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let holding!: (pid: number) => void;
        const held = new Promise<number>((resolve) => {
          holding = resolve;
        });
        const removal = db.client.$transaction(
          async (tx) => {
            await removeProductGameLink(tx, id, gameId);
            const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            holding(pid);
            await released;
          },
          { timeout: 20_000 },
        );
        const heldBy = await Promise.race([held, removal.then(() => Promise.reject(new Error('never held')))]);
        // `then` sends the request without waiting for its answer.
        let settled: string | undefined;
        const waiting = put(creator, id, gameId, { role: ProductGameRole.Supports }).then((answer) => {
          settled = `it answered ${answer.status}`;

          return answer;
        });

        try {
          await expectLockWaiter(barrier, { description: 'the put', heldBy, settledEarly: () => settled });
        } finally {
          release();
          await removal;
        }

        return waiting;
      });

      expectErrorEnvelope(response, { status: 404, code: 'PRODUCT_GAME_NOT_FOUND' });
      await expect(linksOf(id)).resolves.toEqual([]);
    });

    it('needs the right to update the product, and no right to read the game of a link that stands', async () => {
      const { creator, gameId, id } = await arrange({ reach: Reach.Public });
      const other = await actors.user();
      await put(creator, id, gameId, { role: ProductGameRole.Adds }).expect(200);
      // The control: they can read the product and the game.
      await expect(readProduct(other, id)).resolves.toMatchObject({ games: [{ game: { id: gameId } }] });

      for (const refused of [put(other, id, gameId, { role: ProductGameRole.Supports }), unput(other, id, gameId)]) {
        const response = await refused.expect(403);
        expect(response.body.message).toBe("You don't have permission to update this resource.");
      }

      await expect(linksOf(id)).resolves.toEqual([{ gameId, role: ProductGameRole.Adds }]);

      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['update:product:own'],
        resourceType: ResourceType.Product,
      });
      await put(key, id, gameId, { role: ProductGameRole.Supports }).expect(200);
      const otherGame = await arrangeGame({ createdById: creator.user.id, reach: Reach.Public });
      expectErrorEnvelope(await put(key, id, otherGame, { role: ProductGameRole.Adds }), {
        status: 404,
        code: 'PRODUCT_GAME_NOT_FOUND',
      });
    });

    it('answers 404 for a deleted product', async () => {
      const { creator, gameId, id } = await arrange();
      await remove(creator, id).expect(200);

      for (const refused of [put(creator, id, gameId, { role: ProductGameRole.Adds }), unput(creator, id, gameId)]) {
        expectErrorEnvelope(await refused, { status: 404, code: 'PRODUCT_NOT_FOUND' });
      }
    });
  });
});
