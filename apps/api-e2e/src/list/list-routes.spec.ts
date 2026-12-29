import { ListKind, Reach, WishlistPriority } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangeProductEntry } from '../game-collection/game-collection-fixtures';
import { listCollectionsEnvelope } from '../game-collection/game-collection-wire';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import {
  arrangeGame,
  arrangeList,
  arrangePlatformGame,
  arrangeProduct,
  arrangeProductVersion,
  deleteProduct,
  findWishlist,
} from './list-fixtures';
import type { ListEntryWire } from './list-wire';
import {
  listEntriesEnvelope,
  listEntryEnvelope,
  listEnvelope,
  listsEnvelope,
  reorderedEntriesEnvelope,
  reorderedListsEnvelope,
} from './list-wire';

/**
 * The list and list entry routes over a real api and database (#1241): the
 * wishlist every user is given, the rules that tell it from a custom list, what
 * an entry may name, and the whole-order reorder that a concurrent add makes stale.
 * Who may read and write is in `list-authorization.spec.ts`.
 */
describe('list routes (#1241)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const entriesPath = (listId: string) => `/api/lists/${listId}/entries`;

  const addEntry = (actor: AuthenticatedActor, listId: string, body: Record<string, unknown>) =>
    request(baseUrl).post(entriesPath(listId)).set(actor.headers).send(body);

  const readEntries = async (actor: AuthenticatedActor, listId: string) =>
    listEntriesEnvelope(
      await request(baseUrl).get(entriesPath(listId)).set(actor.headers).expect(200),
      'GET /api/lists/:listId/entries',
    ).entries;

  it('gives a newly signed-up user exactly one wishlist with no name (#1241)', async () => {
    const user = await actors.user();

    const page = listsEnvelope(
      await request(baseUrl).get('/api/lists').set(user.headers).expect(200),
      'GET /api/lists',
    );

    expect(page.total).toBe(1);
    const [wishlist] = page.lists;
    expect(wishlist.kind).toBe(ListKind.Wishlist);
    // Without a name a client shows its own translated "Wishlist".
    expect(wishlist.name).toBeNull();
    expect(wishlist.userId).toBe(user.user.id);
    expect(wishlist.reach).toBe(Reach.Private);
    expect(await db.client.list.count({ where: { userId: user.user.id, kind: ListKind.Wishlist } })).toBe(1);
  });

  it('refuses to delete the wishlist with WISHLIST_UNDELETABLE and deletes a custom list with its entries (#1241)', async () => {
    const user = await actors.user();
    const wishlist = await findWishlist(db.client, user.user.id);
    const custom = listEnvelope(
      await request(baseUrl).post('/api/lists').set(user.headers).send({ name: 'Top 100' }).expect(201),
      'POST /api/lists',
    );
    const game = await arrangeGame(db.client);
    await addEntry(user, custom.id, { gameId: game.id }).expect(201);

    const refused = await request(baseUrl).delete(`/api/lists/${wishlist.id}`).set(user.headers).expect(409);
    expect(refused.body.code).toBe('WISHLIST_UNDELETABLE');
    expect(await db.client.list.count({ where: { id: wishlist.id } })).toBe(1);

    await request(baseUrl).delete(`/api/lists/${custom.id}`).set(user.headers).expect(200);
    expect(await db.client.list.count({ where: { id: custom.id } })).toBe(0);
    expect(await db.client.listEntry.count({ where: { listId: custom.id } })).toBe(0);
    // The game stays: only the list's entries went with it.
    expect(await db.client.game.count({ where: { id: game.id } })).toBe(1);
  });

  it('takes a game on any platform or one platform game, once each per list (#1241)', async () => {
    const user = await actors.user();
    const list = await arrangeList(db.client, user.user.id);
    const { gameId, platformGameId } = await arrangePlatformGame(db.client);

    const byGame = listEntryEnvelope(await addEntry(user, list.id, { gameId }).expect(201), 'POST entry by game');
    expect(byGame.gameId).toBe(gameId);
    expect(byGame.platformGameId).toBeNull();
    expect(byGame.game?.id).toBe(gameId);

    // "Catan" on any platform and "Catan" on one platform are different entries.
    const byPlatformGame = listEntryEnvelope(
      await addEntry(user, list.id, { platformGameId }).expect(201),
      'POST entry by platform game',
    );
    expect(byPlatformGame.platformGameId).toBe(platformGameId);
    expect(byPlatformGame.gameId).toBeNull();
    expect(byPlatformGame.platformGame?.game.id).toBe(gameId);
    // Sent as null, not left out, when the platform game has no content type of its own (#1391).
    expect(byPlatformGame.platformGame?.contentType).toBeNull();
    expect(byPlatformGame.position).toBe(byGame.position + 1);

    expect((await addEntry(user, list.id, { gameId }).expect(409)).body.code).toBe('LIST_ENTRY_EXISTS');
    expect((await addEntry(user, list.id, { platformGameId }).expect(409)).body.code).toBe('LIST_ENTRY_EXISTS');

    expect((await addEntry(user, list.id, { gameId, platformGameId }).expect(400)).body.code).toBe(
      'LIST_ENTRY_ONE_TARGET',
    );
    expect((await addEntry(user, list.id, {}).expect(400)).body.code).toBe('LIST_ENTRY_ONE_TARGET');
    expect(await db.client.listEntry.count({ where: { listId: list.id } })).toBe(2);

    // The list carries the number of entries it holds, refused adds not counted.
    const entryCount = async () =>
      listEnvelope(
        await request(baseUrl).get(`/api/lists/${list.id}`).set(user.headers).expect(200),
        'GET /api/lists/:id',
      ).entryCount;
    expect(await entryCount()).toBe(2);
    await request(baseUrl)
      .delete(`${entriesPath(list.id)}/${byGame.id}`)
      .set(user.headers)
      .expect(200);
    expect(await entryCount()).toBe(1);
  });

  it("keeps the wishlist's priorities to the wishlist (#1241)", async () => {
    const user = await actors.user();
    const wishlist = await findWishlist(db.client, user.user.id);
    const custom = await arrangeList(db.client, user.user.id);
    const [first, second] = await Promise.all([arrangeGame(db.client), arrangeGame(db.client)]);

    const onWishlist = listEntryEnvelope(
      await addEntry(user, wishlist.id, { gameId: first.id, priority: WishlistPriority.MustHave }).expect(201),
      'POST entry with a priority on the wishlist',
    );
    expect(onWishlist.priority).toBe(WishlistPriority.MustHave);

    const refused = await addEntry(user, custom.id, { gameId: first.id, priority: WishlistPriority.MustHave }).expect(
      400,
    );
    expect(refused.body.code).toBe('LIST_PRIORITY_WISHLIST_ONLY');

    // The same refusal on an update, and the control that the same entry takes no priority silently.
    const plain = listEntryEnvelope(await addEntry(user, custom.id, { gameId: second.id }).expect(201), 'POST plain');
    expect(plain.priority).toBeNull();
    const refusedUpdate = await request(baseUrl)
      .patch(`${entriesPath(custom.id)}/${plain.id}`)
      .set(user.headers)
      .send({ priority: WishlistPriority.LoveToHave })
      .expect(400);
    expect(refusedUpdate.body.code).toBe('LIST_PRIORITY_WISHLIST_ONLY');

    const changed = listEntryEnvelope(
      await request(baseUrl)
        .patch(`${entriesPath(wishlist.id)}/${onWishlist.id}`)
        .set(user.headers)
        .send({ priority: WishlistPriority.LikeToHave })
        .expect(200),
      'PATCH wishlist entry priority',
    );
    expect(changed.priority).toBe(WishlistPriority.LikeToHave);
  });

  // The reorder writes the whole order, so it must name exactly the entries the
  // list holds. A client that built its order before another device added an
  // entry must be told to reload, and nothing may be written.
  it("reorders a list's entries, and answers LIST_ORDER_STALE to an order missing an entry added meanwhile (#1241)", async () => {
    const user = await actors.user();
    const list = await arrangeList(db.client, user.user.id);
    const [gameA, gameB, gameC] = await Promise.all([
      arrangeGame(db.client),
      arrangeGame(db.client),
      arrangeGame(db.client),
    ]);
    const a = listEntryEnvelope(await addEntry(user, list.id, { gameId: gameA.id }).expect(201), 'POST A');
    const b = listEntryEnvelope(await addEntry(user, list.id, { gameId: gameB.id }).expect(201), 'POST B');
    const orderPath = `${entriesPath(list.id)}/order`;

    // The client reads [A, B] ...
    expect((await readEntries(user, list.id)).map((entry) => entry.id)).toEqual([a.id, b.id]);
    // ... another device adds C ...
    const c = listEntryEnvelope(await addEntry(user, list.id, { gameId: gameC.id }).expect(201), 'POST C');

    // ... and the client's order, missing C, is refused whole.
    const stale = await request(baseUrl)
      .put(orderPath)
      .set(user.headers)
      .send({ entryIds: [b.id, a.id] })
      .expect(409);
    expect(stale.body.code).toBe('LIST_ORDER_STALE');
    expect((await readEntries(user, list.id)).map((entry) => entry.id)).toEqual([a.id, b.id, c.id]);

    // An unknown id, and a repeated one, are no better.
    const unknown = await request(baseUrl)
      .put(orderPath)
      .set(user.headers)
      .send({ entryIds: [a.id, b.id, 'not-an-entry'] })
      .expect(409);
    expect(unknown.body.code).toBe('LIST_ORDER_STALE');
    await request(baseUrl)
      .put(orderPath)
      .set(user.headers)
      .send({ entryIds: [a.id, a.id, b.id] })
      .expect(400);

    // The control: the full set lands, renumbered from 0.
    const reordered = reorderedEntriesEnvelope(
      await request(baseUrl)
        .put(orderPath)
        .set(user.headers)
        .send({ entryIds: [c.id, a.id, b.id] })
        .expect(200),
      'PUT entries/order',
    );
    expect(reordered.map((entry) => [entry.id, entry.position])).toEqual([
      [c.id, 0],
      [a.id, 1],
      [b.id, 2],
    ]);
    expect((await readEntries(user, list.id)).map((entry) => entry.id)).toEqual([c.id, a.id, b.id]);
  });

  // The list reorder writes the whole order of the acting user's lists, the
  // wishlist among them, so it must name exactly the lists they hold. One built
  // before a list was added or removed is refused whole, as one naming another
  // user's list is, and nothing moves.
  it("reorders the acting user's lists, and answers LIST_ORDER_STALE to an order that is not exactly their lists (#1241)", async () => {
    const user = await actors.user();
    const stranger = await actors.user();
    const wishlist = await findWishlist(db.client, user.user.id);
    const a = await arrangeList(db.client, user.user.id, { position: 1 });
    const b = await arrangeList(db.client, user.user.id, { position: 2 });
    const strangersList = await arrangeList(db.client, stranger.user.id);
    const ORDER_PATH = '/api/lists/order';

    const positions = () =>
      db.client.list.findMany({
        where: { userId: { in: [user.user.id, stranger.user.id] } },
        select: { id: true, position: true },
        orderBy: { id: 'asc' },
      });
    const before = await positions();

    // A repeated id is a malformed body, refused before any list is read.
    await request(baseUrl)
      .put(ORDER_PATH)
      .set(user.headers)
      .send({ listIds: [b.id, wishlist.id, a.id, a.id] })
      .expect(400);

    // Missing a list: one added since the client read them.
    const missing = await request(baseUrl)
      .put(ORDER_PATH)
      .set(user.headers)
      .send({ listIds: [b.id, a.id] })
      .expect(409);
    expect(missing.body.code).toBe('LIST_ORDER_STALE');

    // Naming another user's list in place of one of theirs, the same size as the set.
    const foreign = await request(baseUrl)
      .put(ORDER_PATH)
      .set(user.headers)
      .send({ listIds: [b.id, strangersList.id, a.id] })
      .expect(409);
    expect(foreign.body.code).toBe('LIST_ORDER_STALE');

    expect(await positions()).toEqual(before);

    // The control: the full set lands, renumbered from 0, and a read sees that order.
    const reordered = reorderedListsEnvelope(
      await request(baseUrl)
        .put(ORDER_PATH)
        .set(user.headers)
        .send({ listIds: [b.id, wishlist.id, a.id] })
        .expect(200),
      'PUT /api/lists/order',
    );
    expect(reordered.map((list) => [list.id, list.position])).toEqual([
      [b.id, 0],
      [wishlist.id, 1],
      [a.id, 2],
    ]);
    const page = listsEnvelope(
      await request(baseUrl).get('/api/lists').set(user.headers).expect(200),
      'GET /api/lists after the reorder',
    );
    expect(page.lists.map((list) => list.id)).toEqual([b.id, wishlist.id, a.id]);
    // The stranger's list never moved.
    expect((await db.client.list.findUniqueOrThrow({ where: { id: strangersList.id } })).position).toBe(
      strangersList.position,
    );
  });

  // Only the wishlist may go without a name, since a client shows its own
  // translated "Wishlist" in its place; a custom list has nothing to show
  // instead. No route changes a list's kind, so a body naming one is refused.
  it('renames the wishlist and clears its name, refuses a nameless custom list, and refuses a body naming a kind (#1241)', async () => {
    const user = await actors.user();
    const wishlist = await findWishlist(db.client, user.user.id);
    const custom = await arrangeList(db.client, user.user.id);
    const patch = (listId: string, body: Record<string, unknown>) =>
      request(baseUrl).patch(`/api/lists/${listId}`).set(user.headers).send(body);

    const renamed = listEnvelope(await patch(wishlist.id, { name: 'Birthday ideas' }).expect(200), 'PATCH rename');
    expect(renamed.name).toBe('Birthday ideas');

    const cleared = listEnvelope(await patch(wishlist.id, { name: null }).expect(200), 'PATCH clear the name');
    expect(cleared.name).toBeNull();
    expect(cleared.kind).toBe(ListKind.Wishlist);

    const nameless = await patch(custom.id, { name: null }).expect(400);
    expect(nameless.body.code).toBe('LIST_NAME_REQUIRED');
    expect((await db.client.list.findUniqueOrThrow({ where: { id: custom.id } })).name).toBe(custom.name);

    // Beside a field that would otherwise be written, so the refusal is the kind's and nothing lands.
    await patch(wishlist.id, { name: 'Renamed', kind: ListKind.Custom }).expect(400);
    await patch(custom.id, { name: 'Renamed', kind: ListKind.Wishlist }).expect(400);
    const [wishlistAfter, customAfter] = await Promise.all([
      db.client.list.findUniqueOrThrow({ where: { id: wishlist.id } }),
      db.client.list.findUniqueOrThrow({ where: { id: custom.id } }),
    ]);
    expect([wishlistAfter.kind, wishlistAfter.name]).toEqual([ListKind.Wishlist, null]);
    expect([customAfter.kind, customAfter.name]).toEqual([ListKind.Custom, custom.name]);
  });

  // A list shows its entries to whoever can read the list, not only to those
  // who could read each game: the owner chose what to put on it. This is the
  // intended behaviour.
  it("shows a Public list's reader the owner's own Private game, since putting it there was the owner's choice (#1241)", async () => {
    const owner = await actors.user();
    const reader = await actors.user();
    const list = await arrangeList(db.client, owner.user.id, { reach: Reach.Public });
    const privateGame = await arrangeGame(db.client, { createdById: owner.user.id, reach: Reach.Private });

    await addEntry(owner, list.id, { gameId: privateGame.id }).expect(201);

    // The control: the reader can't read the game itself, only see it on the owner's list.
    await addEntry(reader, (await arrangeList(db.client, reader.user.id)).id, { gameId: privateGame.id }).expect(404);
    const entries = await readEntries(reader, list.id);
    expect(entries.map((entry) => entry.game?.id)).toEqual([privateGame.id]);
  });

  // A game can leave the list owner's reach after it was added, when its
  // creator makes it Private. This pins today's behaviour, the one collection
  // rows share, pending the design in #1287 of what a list should do with a
  // game its creator later withdrew; it may change then.
  it("still embeds another user's game on a list after its creator made it Private, as collection rows do (#1241)", async () => {
    const owner = await actors.user();
    const creator = await actors.user();
    const reader = await actors.user();
    const list = await arrangeList(db.client, owner.user.id, { reach: Reach.Public });
    const game = await arrangeGame(db.client, { createdById: creator.user.id, reach: Reach.Public });

    // The owner could read the game when adding it.
    await addEntry(owner, list.id, { gameId: game.id }).expect(201);
    await db.client.game.update({ where: { id: game.id }, data: { reach: Reach.Private } });

    // The control: the owner can no longer add it to another list, so the game is out of their reach now ...
    const otherList = await arrangeList(db.client, owner.user.id);
    await addEntry(owner, otherList.id, { gameId: game.id }).expect(404);
    // ... but the entry already on the list still shows it to the list's reader.
    const entries = await readEntries(reader, list.id);
    expect(entries.map((entry) => entry.game?.id)).toEqual([game.id]);
  });

  it("keeps an entry's Markdown note exactly as written (#1241)", async () => {
    const user = await actors.user();
    const list = await arrangeList(db.client, user.user.id);
    const game = await arrangeGame(db.client);
    const note = '# Why\n\n## Reasons\n\n- plays in <b>30</b> minutes\n- `solo` mode\n\n1. ask Sam\n2. buy *used*  \n';

    const created = listEntryEnvelope(
      await addEntry(user, list.id, { gameId: game.id, note }).expect(201),
      'POST note',
    );
    expect(created.note).toBe(note);

    const [read] = await readEntries(user, list.id);
    expect(read.note).toBe(note);
    expect((await db.client.listEntry.findUniqueOrThrow({ where: { id: created.id } })).note).toBe(note);
  });

  it("lists staff only their own lists while staff still read a stranger's Private list by id (#1241)", async () => {
    const [serverOwner, admin, moderator, plainUser, stranger] = await Promise.all([
      actors.owner(),
      actors.admin(),
      actors.moderator(),
      actors.user(),
      actors.user(),
    ]);
    const strangersList = await arrangeList(db.client, stranger.user.id, { reach: Reach.Private });
    const staff = [
      ['an admin', admin],
      ['a moderator', moderator],
      ["the server's Owner", serverOwner],
    ] as const;

    // The control: staff read the stranger's list by id through their read grants, and a plain user is refused
    // the same list, so the list below can't pass merely because nobody could read it.
    for (const [who, actor] of staff) {
      const read = listEnvelope(
        await request(baseUrl).get(`/api/lists/${strangersList.id}`).set(actor.headers).expect(200),
        `GET /api/lists/:id as ${who}`,
      );
      expect(read.id).toBe(strangersList.id);
    }

    await request(baseUrl).get(`/api/lists/${strangersList.id}`).set(plainUser.headers).expect(404);

    for (const [who, actor] of staff) {
      const page = listsEnvelope(
        await request(baseUrl).get('/api/lists').set(actor.headers).expect(200),
        `GET /api/lists as ${who}`,
      );
      // Only their own: the wishlist provisioning gave them.
      expect(page.lists.map((list) => list.userId)).toEqual([actor.user.id]);
      expect(page.lists.map((list) => list.id)).not.toContain(strangersList.id);
      expect(page.total).toBe(1);
    }
  });

  describe('products on a list (#1573)', () => {
    const patchEntry = (actor: AuthenticatedActor, listId: string, entryId: string, body: Record<string, unknown>) =>
      request(baseUrl)
        .patch(`${entriesPath(listId)}/${entryId}`)
        .set(actor.headers)
        .send(body);

    const added = async (actor: AuthenticatedActor, listId: string, body: Record<string, unknown>) =>
      listEntryEnvelope(await addEntry(actor, listId, body).expect(201), 'POST entry');

    const patched = async (actor: AuthenticatedActor, listId: string, entryId: string, body: Record<string, unknown>) =>
      listEntryEnvelope(await patchEntry(actor, listId, entryId, body).expect(200), 'PATCH entry');

    /** What an entry says of its product and version: all null when the reader may not see them. */
    const productOf = ({ entity, product, productId, productVersion, productVersionId }: ListEntryWire) => ({
      entity,
      product,
      productId,
      productVersion,
      productVersionId,
    });

    const HIDDEN = { entity: 'product', product: null, productId: null, productVersion: null, productVersionId: null };

    it('puts a product on a custom list and on the wishlist, once each, with a priority on the wishlist', async () => {
      const user = await actors.user();
      const wishlist = await findWishlist(db.client, user.user.id);
      const custom = await arrangeList(db.client, user.user.id);
      const { productId, title } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      const listed = await added(user, custom.id, { productId });
      expect(listed).toMatchObject({
        entity: 'product',
        game: null,
        gameId: null,
        platformGame: null,
        platformGameId: null,
        product: { id: productId, title },
        productId,
        productVersion: null,
        productVersionId: null,
      });

      const wanted = await added(user, wishlist.id, { priority: WishlistPriority.MustHave, productId });
      expect(wanted.priority).toBe(WishlistPriority.MustHave);

      for (const listId of [custom.id, wishlist.id]) {
        expect((await addEntry(user, listId, { productId }).expect(409)).body.code).toBe('LIST_ENTRY_EXISTS');
      }

      expect(await db.client.listEntry.count({ where: { productId } })).toBe(2);
    });

    it('refuses none, or two, of a game, a platform game and a product with LIST_ENTRY_ONE_TARGET', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { gameId, platformGameId } = await arrangePlatformGame(db.client);
      const { productId, versionId } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      for (const body of [
        {},
        { productVersionId: versionId },
        { gameId, productId },
        { platformGameId, productId },
        { gameId, platformGameId, productId },
      ]) {
        const refused = await addEntry(user, list.id, body).expect(400);
        expect([body, refused.body.code]).toEqual([body, 'LIST_ENTRY_ONE_TARGET']);
      }

      expect(await db.client.listEntry.count({ where: { listId: list.id } })).toBe(0);
    });

    it('answers PRODUCT_NOT_FOUND for a product that is missing, deleted or not the actor’s to read', async () => {
      const [user, stranger] = await Promise.all([actors.user(), actors.user()]);
      const list = await arrangeList(db.client, user.user.id);
      const hidden = await arrangeProduct(db.client, stranger.user.id, Reach.Private);
      const deleted = await arrangeProduct(db.client, user.user.id, Reach.Private);
      await deleteProduct(db.client, deleted.productId);

      // A version of a product the actor can't read answers as a missing product
      // does, so sending one tells them nothing.
      for (const productId of ['no-such-product', hidden.productId, hidden.versionId, deleted.productId]) {
        const refused = await addEntry(user, list.id, { productId }).expect(404);
        expect(refused.body.code).toBe('PRODUCT_NOT_FOUND');
      }

      expect(await db.client.listEntry.count({ where: { listId: list.id } })).toBe(0);
    });

    it('refuses a version sent as the product with LIST_ENTRY_NAMES_VERSION', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { versionId } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      const refused = await addEntry(user, list.id, { productId: versionId }).expect(400);

      expect(refused.body.code).toBe('LIST_ENTRY_NAMES_VERSION');
      expect(await db.client.listEntry.count({ where: { listId: list.id } })).toBe(0);
    });

    it('takes one of a product’s versions, which can be changed and cleared, and keeps one entry per product', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { productId, versionId, versionTitle } = await arrangeProduct(db.client, user.user.id, Reach.Private);
      const second = await arrangeProductVersion(db.client, productId);

      const entry = await added(user, list.id, { productId, productVersionId: versionId });
      expect(entry).toMatchObject({
        productId,
        productVersion: { id: versionId, title: versionTitle },
        productVersionId: versionId,
      });

      const changed = await patched(user, list.id, entry.id, { productVersionId: second.id });
      expect(changed).toMatchObject({ productVersion: { id: second.id }, productVersionId: second.id });

      const cleared = await patched(user, list.id, entry.id, { productVersionId: null });
      expect(cleared).toMatchObject({ productId, productVersion: null, productVersionId: null });

      const again = await addEntry(user, list.id, { productId, productVersionId: second.id }).expect(409);
      expect(again.body.code).toBe('LIST_ENTRY_EXISTS');
    });

    it('refuses a product version on an entry that names no product with LIST_ENTRY_VERSION_NEEDS_PRODUCT', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { gameId, platformGameId } = await arrangePlatformGame(db.client);
      const { versionId: productVersionId } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      for (const body of [{ gameId }, { platformGameId }]) {
        const refused = await addEntry(user, list.id, { ...body, productVersionId }).expect(400);
        expect(refused.body.code).toBe('LIST_ENTRY_VERSION_NEEDS_PRODUCT');
      }

      const entry = await added(user, list.id, { gameId });
      const refused = await patchEntry(user, list.id, entry.id, { productVersionId }).expect(400);
      expect(refused.body.code).toBe('LIST_ENTRY_VERSION_NEEDS_PRODUCT');
      expect((await db.client.listEntry.findUniqueOrThrow({ where: { id: entry.id } })).productVersionId).toBeNull();
    });

    it('answers PRODUCT_VERSION_NOT_FOUND for a version that is missing, deleted or of another product', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const own = await arrangeProduct(db.client, user.user.id, Reach.Private);
      const other = await arrangeProduct(db.client, user.user.id, Reach.Private);
      const deleted = await arrangeProductVersion(db.client, own.productId);
      await deleteProduct(db.client, deleted.id);

      // A product is not a version of itself, so it answers as the rest do.
      const versions = ['no-such-version', deleted.id, other.versionId, other.productId, own.productId];
      for (const productVersionId of versions) {
        const refused = await addEntry(user, list.id, { productId: own.productId, productVersionId }).expect(404);
        expect(refused.body.code).toBe('PRODUCT_VERSION_NOT_FOUND');
      }

      const entry = await added(user, list.id, { productId: own.productId });

      for (const productVersionId of versions) {
        const refused = await patchEntry(user, list.id, entry.id, { productVersionId }).expect(404);
        expect(refused.body.code).toBe('PRODUCT_VERSION_NOT_FOUND');
      }
    });

    // Owning an entry for a product doesn't open versions added to it since,
    // though what the entry already names stays the owner's.
    it('takes no new version of a product that went Private since, and keeps the one the entry holds', async () => {
      const [user, creator] = await Promise.all([actors.user(), actors.user()]);
      const list = await arrangeList(db.client, user.user.id);
      const { productId, versionId } = await arrangeProduct(db.client, creator.user.id, Reach.Public);
      const entry = await added(user, list.id, { productId, productVersionId: versionId });
      const since = await arrangeProductVersion(db.client, productId);
      await db.client.product.updateMany({
        where: { OR: [{ id: productId }, { parentId: productId }] },
        data: { reach: Reach.Private },
      });

      const refused = await patchEntry(user, list.id, entry.id, { productVersionId: since.id }).expect(404);
      expect(refused.body.code).toBe('PRODUCT_VERSION_NOT_FOUND');

      // Sending the version the entry holds back with another change puts nothing new on it.
      const kept = await patched(user, list.id, entry.id, { note: 'Signed copy', productVersionId: versionId });
      expect(kept).toMatchObject({ note: 'Signed copy', productId, productVersionId: versionId });
    });

    it('patches the note of an entry whose version was deleted since', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { productId, versionId } = await arrangeProduct(db.client, user.user.id, Reach.Private);
      const entry = await added(user, list.id, { productId, productVersionId: versionId });
      await deleteProduct(db.client, versionId);

      for (const body of [{ note: 'Still want it' }, { note: 'Really', productVersionId: versionId }]) {
        const kept = await patched(user, list.id, entry.id, body);
        expect(kept).toMatchObject({ note: body.note, productVersion: { id: versionId }, productVersionId: versionId });
      }
    });

    it('marks a friend’s entry of a product as wishlisted when the wishlist names one of its versions', async () => {
      const [viewer, owner] = await Promise.all([actors.user(), actors.user()]);
      const { productId, versionId } = await arrangeProduct(db.client, owner.user.id, Reach.Public);
      const entryId = await arrangeProductEntry(db.client, owner.user.id, { productId, reach: Reach.Public });
      const wishlist = await findWishlist(db.client, viewer.user.id);
      await added(viewer, wishlist.id, { productId, productVersionId: versionId });

      const { collections } = listCollectionsEnvelope(
        await request(baseUrl).get(`/api/users/${owner.user.id}/game-collections`).set(viewer.headers).expect(200),
        'GET /api/users/:userId/game-collections',
      );

      expect(collections).toMatchObject([{ id: entryId, onWishlist: true }]);
    });

    it('refuses a release on an entry that names a product with LIST_ENTRY_RELEASE_NEEDS_PLATFORM_GAME', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { platformGameId } = await arrangePlatformGame(db.client);
      const { id: releaseId } = await db.client.gameRelease.create({
        data: { platformGameId, editionKey: 'e2e-edition' },
        select: { id: true },
      });
      const { productId } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      const onAdd = await addEntry(user, list.id, { productId, releaseId }).expect(400);
      expect(onAdd.body.code).toBe('LIST_ENTRY_RELEASE_NEEDS_PLATFORM_GAME');

      const entry = await added(user, list.id, { productId });
      const onPatch = await patchEntry(user, list.id, entry.id, { releaseId }).expect(400);
      expect(onPatch.body.code).toBe('LIST_ENTRY_RELEASE_NEEDS_PLATFORM_GAME');
    });

    it('keeps a row whose product the reader can’t see, naming nothing of it, while its owner sees it, also once deleted', async () => {
      const [owner, reader, admin] = await Promise.all([actors.user(), actors.user(), actors.admin()]);
      const list = await arrangeList(db.client, owner.user.id, { reach: Reach.Public });
      const hidden = await arrangeProduct(db.client, owner.user.id, Reach.Private);
      const shown = await arrangeProduct(db.client, owner.user.id, Reach.Public);
      const game = await arrangeGame(db.client);
      const first = await added(owner, list.id, { productId: hidden.productId, productVersionId: hidden.versionId });
      const second = await added(owner, list.id, { gameId: game.id });
      const third = await added(owner, list.id, { productId: shown.productId, productVersionId: shown.versionId });
      const order = [first.id, second.id, third.id];
      const pageFor = async (actor: AuthenticatedActor) => {
        const page = listEntriesEnvelope(
          await request(baseUrl).get(entriesPath(list.id)).set(actor.headers).expect(200),
          'GET /api/lists/:listId/entries',
        );
        expect([page.entries.map((entry) => entry.id), page.total]).toEqual([order, 3]);

        return page.entries;
      };

      const readerPage = await pageFor(reader);
      expect(productOf(readerPage[0])).toEqual(HIDDEN);
      expect(productOf(readerPage[1])).toEqual({ ...HIDDEN, entity: 'game' });
      expect(productOf(readerPage[2])).toMatchObject({
        product: { id: shown.productId, title: shown.title },
        productId: shown.productId,
        productVersion: { id: shown.versionId, title: shown.versionTitle },
        productVersionId: shown.versionId,
      });
      for (const secret of [hidden.productId, hidden.title, hidden.versionId, hidden.versionTitle]) {
        expect(JSON.stringify(readerPage[0])).not.toContain(secret);
      }

      await deleteProduct(db.client, hidden.productId);
      await deleteProduct(db.client, shown.productId);

      const ownerPage = await pageFor(owner);
      expect(productOf(ownerPage[0])).toMatchObject({
        product: { id: hidden.productId },
        productVersion: { id: hidden.versionId },
      });
      expect(productOf(ownerPage[2])).toMatchObject({
        product: { id: shown.productId },
        productVersion: { id: shown.versionId },
      });
      // Deleted, so hidden from everyone else, staff too.
      for (const actor of [reader, admin]) {
        const page = await pageFor(actor);
        expect([productOf(page[0]), productOf(page[2])]).toEqual([HIDDEN, HIDDEN]);
      }
    });

    it('answers a product entry in one shape from add, patch, reorder and list', async () => {
      const user = await actors.user();
      const list = await arrangeList(db.client, user.user.id);
      const { productId, versionId } = await arrangeProduct(db.client, user.user.id, Reach.Private);

      const created = await added(user, list.id, { productId, productVersionId: versionId });
      const updated = await patched(user, list.id, created.id, { note: 'Signed copy' });
      const [reordered] = reorderedEntriesEnvelope(
        await request(baseUrl)
          .put(`${entriesPath(list.id)}/order`)
          .set(user.headers)
          .send({ entryIds: [created.id] })
          .expect(200),
        'PUT entries/order',
      );
      const [read] = await readEntries(user, list.id);

      expect(created).toMatchObject({ product: { id: productId }, productVersion: { id: versionId } });
      for (const answer of [updated, reordered, read]) {
        expect(Object.keys(answer).sort()).toEqual(Object.keys(created).sort());
        expect(productOf(answer)).toEqual(productOf(created));
      }
    });
  });
});
