import type { Prisma } from '@bge/database';
import {
  AuthType,
  ContentType,
  DatePrecision,
  GameMedium,
  GameRemovalReason,
  ListKind,
  PlatformType,
  Reach,
  ResourceType,
} from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import request from 'supertest';
import { gameLinks } from '../game/game-wire';
import { arrangeList, arrangePlatformGame as arrangeSiblingPlatformGame, findWishlist } from '../list/list-fixtures';
import type { Caller } from '../support/api-key';
import { mintApiKey, mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { HttpResponseLike, RequestDescription } from '../support/wire';
import { platformGameOf } from './game-collection-fixtures';
import type { CollectionRowPlatformGameWire, PlayerAndPlayTimeField } from './game-collection-wire';
import {
  collectionRowPlatformGame,
  listCollectionsEnvelope,
  ownerRowCopies,
  readCollectionEnvelope,
} from './game-collection-wire';

/**
 * What a collection row embeds of its game and platform game (#1070), against
 * real rows. A client filters, sorts and nests a collection on the device, so
 * each row carries the facts that takes: the game's content type, year,
 * players and play time, the platform game's overrides of those, and the
 * platform's type. Each fact is named in the include, so no column ships by
 * default (#460).
 */
describe('collection rows (#1070)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const COLLECTIONS_PATH = '/api/game-collections';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const token = () => randomUUID().slice(0, 8);

  interface PlatformGameOptions {
    /** The game's own values, its reach included. */
    readonly game?: Partial<Prisma.GameUncheckedCreateInput>;

    /**
     * The platform game's overrides of the game's players, play time and
     * content type, and its platform when not the seeded Tabletop one (#1391).
     */
    readonly platformGame?: Pick<Prisma.PlatformGameUncheckedCreateInput, PlayerAndPlayTimeField> &
      Partial<Pick<Prisma.PlatformGameUncheckedCreateInput, 'contentType' | 'platformId'>>;
  }

  /** A game of its own and its platform game, on the seeded Tabletop platform unless the options name another. */
  const arrangePlatformGame = async (options: PlatformGameOptions = {}) => {
    const tabletop = await tabletopPlatform(db.client);
    const game = await db.client.game.create({
      data: { title: `e2e game ${token()}`, ...options.game },
      select: { id: true },
    });
    const platformGame = await db.client.platformGame.create({
      data: { gameId: game.id, platformId: tabletop.id, ...options.platformGame },
      select: { id: true },
    });

    return { gameId: game.id, platformGameId: platformGame.id };
  };

  /** One collection entry for `ownerId` on a platform game of its own. `reach` is the entry's. */
  const arrangeRow = async (
    ownerId: string,
    { reach, ...options }: PlatformGameOptions & { readonly reach: Reach },
  ) => {
    const { gameId, platformGameId } = await arrangePlatformGame(options);
    const entry = await db.client.gameCollection.create({
      data: { userId: ownerId, platformGameId, medium: GameMedium.Physical, reach },
      select: { id: true },
    });

    return { entryId: entry.id, gameId };
  };

  const listOwn = (caller: Caller) => request(baseUrl).get(COLLECTIONS_PATH).set(caller.headers);

  const readEntry = (actor: AuthenticatedActor, id: string) =>
    request(baseUrl).get(`${COLLECTIONS_PATH}/${id}`).set(actor.headers);

  /** The platform game embedded in the row for `entryId` on a page of collection rows. */
  const embeddedOnPage = (
    response: HttpResponseLike,
    entryId: string,
    description: RequestDescription,
  ): CollectionRowPlatformGameWire => {
    const row = listCollectionsEnvelope(response, description).collections.find((listed) => listed.id === entryId);
    if (row === undefined) {
      throw new Error(`${description}: the page carried no row for entry ${entryId}`);
    }

    return collectionRowPlatformGame(row, description);
  };

  /** The platform game embedded in the one row a response carries. */
  const embeddedIn = (response: HttpResponseLike, description: RequestDescription): CollectionRowPlatformGameWire =>
    collectionRowPlatformGame(readCollectionEnvelope(response, description).collection, description);

  /** The entry's embedded platform game, from the owner's list and from its own read, in that order. */
  const embeddedEverywhere = async (
    owner: AuthenticatedActor,
    entryId: string,
  ): Promise<readonly CollectionRowPlatformGameWire[]> => [
    embeddedOnPage(await listOwn(owner).expect(200), entryId, `GET ${COLLECTIONS_PATH} as the owner`),
    embeddedIn(await readEntry(owner, entryId).expect(200), `GET ${COLLECTIONS_PATH}/:id as the owner`),
  ];

  interface BaseGameOptions {
    readonly deletedAt?: Date | null;

    /**
     * The platforms the game has a platform game on: the seeded Tabletop one
     * unless given. A row lists a base game only when it has a platform game
     * on the row's platform (#1391).
     */
    readonly platformIds?: readonly string[];
  }

  /** A game of `createdById`'s, with a platform game on each of its platforms. */
  const arrangeGame = async (
    createdById: string,
    reach: Reach,
    title: string,
    { deletedAt = null, platformIds }: BaseGameOptions = {},
  ) => {
    const game = await db.client.game.create({ data: { title, reach, createdById, deletedAt }, select: { id: true } });
    const onPlatforms = platformIds ?? [(await tabletopPlatform(db.client)).id];
    await db.client.platformGame.createMany({
      data: onPlatforms.map((platformId) => ({ gameId: game.id, platformId })),
    });

    return game;
  };

  const arrangeLink = (baseGameId: string, expansionGameId: string) =>
    db.client.gameExpansion.create({ data: { baseGameId, expansionGameId }, select: { id: true } });

  /** A PC platform of this test's own, beside the seeded Tabletop one (#1391). */
  const arrangePcPlatform = async () => {
    const slug = `e2e-pc-${token()}`;
    const platform = await db.client.platform.create({
      data: { name: slug, slug, platformType: PlatformType.PC },
      select: { id: true },
    });

    return platform.id;
  };

  it("sends the game's and platform game's list facts on every collection row (#1070)", async () => {
    // Actors first, rows before anyone's first authenticated request (#256
    // ordering rule): the ability cache fills lazily per user.
    const owner = await actors.user();
    const full = await arrangeRow(owner.user.id, {
      reach: Reach.Private,
      game: {
        contentType: ContentType.Expansion,
        publishYear: 2001,
        minPlayers: 2,
        maxPlayers: 4,
        minPlayTime: 30,
        maxPlayTime: 60,
      },
      // The platform game's content type overrides the game's (#1391).
      platformGame: {
        contentType: ContentType.StandaloneExpansion,
        minPlayers: 1,
        maxPlayers: 5,
        minPlayTime: 20,
        maxPlayTime: 90,
      },
    });
    const bare = await arrangeRow(owner.user.id, { reach: Reach.Private });
    const { platformType } = await tabletopPlatform(db.client);

    for (const platformGame of await embeddedEverywhere(owner, full.entryId)) {
      expect(platformGame.game).toMatchObject({
        id: full.gameId,
        contentType: ContentType.Expansion,
        publishYear: 2001,
        minPlayers: 2,
        maxPlayers: 4,
        minPlayTime: 30,
        maxPlayTime: 60,
      });
      expect(platformGame).toMatchObject({
        contentType: ContentType.StandaloneExpansion,
        minPlayers: 1,
        maxPlayers: 5,
        minPlayTime: 20,
        maxPlayTime: 90,
      });
      expect(platformGame.platform.platformType).toBe(platformType);
    }

    // A fact the game or platform game leaves unset is sent as null, never left
    // off: a client reading an absent key cannot tell "unknown" from "not sent".
    // A platform game with no content type of its own sends null, and the
    // client falls back to the game's (#1391).
    for (const platformGame of await embeddedEverywhere(owner, bare.entryId)) {
      expect(platformGame.game).toMatchObject({
        id: bare.gameId,
        contentType: ContentType.BaseGame,
        publishYear: null,
        minPlayers: null,
        maxPlayers: null,
        minPlayTime: null,
        maxPlayTime: null,
      });
      expect(platformGame).toMatchObject({
        contentType: null,
        minPlayers: null,
        maxPlayers: null,
        minPlayTime: null,
        maxPlayTime: null,
      });
    }
  });

  /**
   * `onWishlist` on another user's collection (#1241): whether the row's game is
   * on the ACTING USER's wishlist. A wishlisted game matches every platform game
   * of it; a wishlisted platform game matches only itself.
   */
  it("marks a friend's copy of a game on the acting user's wishlist, by game or by platform game (#1241)", async () => {
    const owner = await actors.user();
    const viewer = await actors.user();
    const anonymousUser = await actors.anonymous();

    // Wishlisted as a game: every platform game of it matches.
    const byGame = await arrangeRow(owner.user.id, { reach: Reach.Public });
    // Wishlisted as a platform game: that one matches, its sibling does not.
    const byPlatformGame = await arrangeRow(owner.user.id, { reach: Reach.Public });
    const sibling = await arrangeSiblingPlatformGame(db.client, { gameId: byPlatformGame.gameId });
    const siblingEntry = await db.client.gameCollection.create({
      data: {
        userId: owner.user.id,
        platformGameId: sibling.platformGameId,
        medium: GameMedium.Physical,
        reach: Reach.Public,
      },
      select: { id: true },
    });
    // On the OWNER's wishlist only, which says nothing about the acting user's.
    const ownersWish = await arrangeRow(owner.user.id, { reach: Reach.Public });
    const unwanted = await arrangeRow(owner.user.id, { reach: Reach.Public });

    const byPlatformGameId = (await platformGameOf(db.client, byPlatformGame.entryId)).platformGameId;

    const viewersWishlist = await findWishlist(db.client, viewer.user.id);
    const ownersWishlist = await findWishlist(db.client, owner.user.id);
    await db.client.listEntry.createMany({
      data: [
        { listId: viewersWishlist.id, gameId: byGame.gameId, position: 0 },
        { listId: viewersWishlist.id, platformGameId: byPlatformGameId, position: 1 },
        { listId: ownersWishlist.id, gameId: ownersWish.gameId, position: 0 },
      ],
    });

    const path = `/api/users/${owner.user.id}/game-collections`;
    const asViewer = listCollectionsEnvelope(
      await request(baseUrl).get(path).set(viewer.headers).expect(200),
      'GET /api/users/:userId/game-collections as the wishlist owner',
    );
    const flagOf = (envelope: typeof asViewer, entryId: string) =>
      envelope.collections.find((row) => row.id === entryId)?.onWishlist;

    expect(flagOf(asViewer, byGame.entryId)).toBe(true);
    expect(flagOf(asViewer, byPlatformGame.entryId)).toBe(true);
    expect(flagOf(asViewer, siblingEntry.id)).toBe(false);
    expect(flagOf(asViewer, ownersWish.entryId)).toBe(false);
    expect(flagOf(asViewer, unwanted.entryId)).toBe(false);

    // An anonymous user holds no list read, so it gets null, never false. The
    // Public rows reach it, so the null is not an artefact of an empty page.
    const asAnonymousUser = listCollectionsEnvelope(
      await request(baseUrl).get(path).set(anonymousUser.headers).expect(200),
      'GET /api/users/:userId/game-collections as an anonymous user',
    );
    expect(asAnonymousUser.collections.map((row) => row.id)).toContain(byGame.entryId);
    expect(asAnonymousUser.collections.map((row) => row.onWishlist)).toEqual(
      asAnonymousUser.collections.map(() => null),
    );

    // The acting user's own collection carries no such field.
    const own = listCollectionsEnvelope(await listOwn(owner).expect(200), `GET ${COLLECTIONS_PATH} as the owner`);
    expect(own.collections.every((row) => !('onWishlist' in row))).toBe(true);
  });

  /**
   * A key whose list grant is pinned to one custom list holds list read, so the
   * access check passes, but its ceiling never reaches the owner's wishlist. It
   * gets null, never false: "not yours to know" must not read as "not on your
   * wishlist" (#1241). The control is the same owner's key with the list grant
   * unpinned, which sees the same row as wishlisted.
   */
  it('answers null, not false, to a key whose list grant is pinned to a custom list (#1241)', async () => {
    const owner = await actors.user();
    const viewer = await actors.user();
    const wished = await arrangeRow(owner.user.id, { reach: Reach.Public });
    const viewersWishlist = await findWishlist(db.client, viewer.user.id);
    await db.client.listEntry.create({ data: { listId: viewersWishlist.id, gameId: wished.gameId, position: 0 } });
    const custom = await arrangeList(db.client, viewer.user.id, { kind: ListKind.Custom });

    // The row is another user's Public one, which the viewer reads through
    // `read:game_collection:public`: `read:game_collection` is their own rows
    // alone, and a key scope keeps that condition (#266).
    const collectionRead = { slugs: ['read:game_collection:public'], resourceType: ResourceType.GameCollection };
    const listRead = { slugs: ['read:list'], resourceType: ResourceType.List };
    const unpinned = await mintApiKey(baseUrl, db.client, viewer, [collectionRead, listRead]);
    const pinned = await mintApiKeyWithArrangedScopes(baseUrl, db.client, viewer, [
      collectionRead,
      { ...listRead, resourceId: custom.id },
    ]);

    const path = `/api/users/${owner.user.id}/game-collections`;
    const flagFor = async (key: Caller, who: string) =>
      listCollectionsEnvelope(
        await request(baseUrl).get(path).set(key.headers).expect(200),
        `GET /api/users/:userId/game-collections with ${who}`,
      ).collections.find((row) => row.id === wished.entryId)?.onWishlist;

    expect(await flagFor(unpinned, 'a key holding read:list')).toBe(true);
    expect(await flagFor(pinned, 'a key holding read:list pinned to a custom list')).toBeNull();
  });

  /**
   * A bundle is one product, so owning it is one collection entry (#1394). Its
   * contents links name the games inside it on the game detail and add no
   * entry of their own. The bundle's entry is the control on the same page,
   * and the bundle's detail shows the contents link is there.
   */
  it('owning a bundle makes one collection entry, none for its contents (#1394)', async () => {
    const owner = await actors.user();
    const t = token();
    // Disabled, so nothing reaches for a coordinator over it.
    const gateway = await db.client.dataGateway.create({
      data: {
        name: `Bundle gateway ${t}`,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
        enabled: false,
      },
      select: { id: true },
    });
    const bundle = await arrangePlatformGame({
      game: { title: `Dominion: Big Box ${t}`, reach: Reach.Public, contentType: ContentType.Bundle },
    });
    const contained = await arrangePlatformGame({ game: { title: `Dominion ${t}`, reach: Reach.Public } });
    // What an import leaves: the bundle's DataGateway link names the game it contains.
    await db.client.gameSource.create({
      data: { gameId: bundle.gameId, gatewayId: gateway.id, externalId: '137166', contentExternalIds: ['36218'] },
    });
    await db.client.gameSource.create({
      data: { gameId: contained.gameId, gatewayId: gateway.id, externalId: '36218' },
    });

    const created = await request(baseUrl)
      .post(COLLECTIONS_PATH)
      .set(owner.headers)
      .send({ platformGameId: bundle.platformGameId, medium: GameMedium.Physical })
      .expect(201);
    const entryId = readCollectionEnvelope(created, `POST ${COLLECTIONS_PATH}`).collection.id;

    const own = listCollectionsEnvelope(await listOwn(owner).expect(200), `GET ${COLLECTIONS_PATH} as the owner`);
    expect(own.collections.map(({ id, platformGameId }) => ({ id, platformGameId }))).toEqual([
      { id: entryId, platformGameId: bundle.platformGameId },
    ]);
    expect(own.total).toBe(1);
    // No one's collection gained the contained game, the owner's or another's.
    expect(await db.client.gameCollection.count({ where: { platformGame: { gameId: contained.gameId } } })).toBe(0);

    // The control: the contents link holds, so the single entry above is not
    // because the bundle names nothing.
    const bundleDetail = await request(baseUrl).get(`/api/games/${bundle.gameId}`).set(owner.headers).expect(200);
    expect(
      gameLinks(bundleDetail, 'GET /api/games/:id of the bundle as the owner').contents.map((link) => link.gameId),
    ).toEqual([contained.gameId]);
  });

  /**
   * The entry stores no quantity: a row's `quantity` counts the copies the
   * owner still has (#1231). An add creates the entry with one copy, a
   * repeated add adds none, a removal removes every copy still owned, and an
   * add after a removal adds one new copy, while the removed copy keeps its
   * removal.
   */
  it("a row's quantity counts the copies the owner still has, through an add, a repeat, a removal and an add-back (#1231)", async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame();
    const added = async (description: RequestDescription) =>
      readCollectionEnvelope(
        await request(baseUrl)
          .post(COLLECTIONS_PATH)
          .set(owner.headers)
          .send({ platformGameId, medium: GameMedium.Physical })
          .expect(201),
        description,
      ).collection;

    const created = await added(`POST ${COLLECTIONS_PATH}`);
    expect(created.quantity).toBe(1);
    expect(await added(`POST ${COLLECTIONS_PATH} again`)).toMatchObject({ id: created.id, quantity: 1 });

    const removed = readCollectionEnvelope(
      await request(baseUrl)
        .delete(`${COLLECTIONS_PATH}/${created.id}`)
        .query({ reason: GameRemovalReason.Sold })
        .set(owner.headers)
        .expect(200),
      `DELETE ${COLLECTIONS_PATH}/:id`,
    ).collection;
    expect(removed.quantity).toBe(0);

    expect(await added(`POST ${COLLECTIONS_PATH} after the removal`)).toMatchObject({ id: created.id, quantity: 1 });
    expect(
      readCollectionEnvelope(await readEntry(owner, created.id).expect(200), `GET ${COLLECTIONS_PATH}/:id`).collection
        .quantity,
    ).toBe(1);

    const copies = await db.client.collectionCopy.findMany({
      where: { entryId: created.id },
      orderBy: { createdAt: 'asc' },
      select: { removedAt: true, removedOn: true, removedOnPrecision: true, removeReason: true },
    });
    expect(copies).toEqual([
      {
        removedAt: expect.any(Date),
        removedOn: expect.any(Date),
        removedOnPrecision: DatePrecision.Day,
        removeReason: GameRemovalReason.Sold,
      },
      { removedAt: null, removedOn: null, removedOnPrecision: null, removeReason: null },
    ]);
    // The removal is dated the UTC day it was recorded on.
    expect(copies[0]?.removedOn?.toISOString()).toBe(
      `${copies[0]?.removedAt?.toISOString().slice(0, 10)}T00:00:00.000Z`,
    );
  });

  /**
   * An expansion's base games on a row (#1070): the ones that are live and that
   * the viewer could open by id, the rule `GET /games/:id` uses, and that have
   * a platform game on the row's platform (#1391). Each denial is paired with a
   * control on the same row, so it cannot pass because the links were never
   * there or reached no one. No route writes a link yet, so links are arranged
   * directly.
   */
  describe("an expansion's base games", () => {
    it("names the owner's Private base game on the owner's row and on no one else's (#1070)", async () => {
      const owner = await actors.user();
      const stranger = await actors.user();
      const anonymousUser = await actors.anonymous();
      const privateBase = await arrangeGame(owner.user.id, Reach.Private, `A private base ${token()}`);
      const publicBase = await arrangeGame(owner.user.id, Reach.Public, `B public base ${token()}`);
      // A standalone expansion, so every link reads `isStandalone: true`, the
      // add-on's own value (#1391).
      const expansion = await arrangeRow(owner.user.id, {
        reach: Reach.Public,
        game: { reach: Reach.Public, createdById: owner.user.id, contentType: ContentType.StandaloneExpansion },
      });
      await arrangeLink(privateBase.id, expansion.gameId);
      await arrangeLink(publicBase.id, expansion.gameId);

      // The control: the owner's row names both, in base game title order.
      const owners = embeddedOnPage(
        await listOwn(owner).expect(200),
        expansion.entryId,
        `GET ${COLLECTIONS_PATH} as the owner`,
      );
      expect(owners.game.baseGames).toEqual([
        { gameId: privateBase.id, isStandalone: true },
        { gameId: publicBase.id, isStandalone: true },
      ]);

      // Anyone else reads the same row with the Private base game left out and
      // the Public one still named, so the links did reach them. An anonymous
      // user opens the Public one through `read:game:public` (#1076).
      const viewers = [
        ['a stranger', stranger],
        ['an anonymous user', anonymousUser],
      ] as const;
      for (const [who, viewer] of viewers) {
        const response = await request(baseUrl)
          .get(`/api/users/${owner.user.id}/game-collections`)
          .set(viewer.headers)
          .expect(200);
        const seen = embeddedOnPage(response, expansion.entryId, `GET /api/users/:userId/game-collections as ${who}`);

        expect(seen.game.baseGames).toEqual([{ gameId: publicBase.id, isStandalone: true }]);
        expect(JSON.stringify(response.body)).not.toContain(privateBase.id);
      }
    });

    // A key's Game ceiling is a deny-all when it holds no game read. That
    // deny-all sits in the link read's own `where`, so the read fails closed
    // to no base games rather than refusing the rows the key may list.
    it('lists a key holding only the collection read its rows with no base game named, rather than refusing them (#1070)', async () => {
      const owner = await actors.user();
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e base ${token()}`);
      const expansion = await arrangeRow(owner.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.Expansion },
      });
      await arrangeLink(base.id, expansion.gameId);
      const collectionRead = { slugs: ['read:game_collection'], resourceType: ResourceType.GameCollection };
      const collectionOnly = await mintApiKey(baseUrl, db.client, owner, collectionRead);
      const withGameRead = await mintApiKey(baseUrl, db.client, owner, [
        collectionRead,
        { slugs: ['read:game'], resourceType: ResourceType.Game },
      ]);

      // The control: the same owner's key, with their own-games read beside
      // it, names the base game they created.
      const named = embeddedOnPage(
        await listOwn(withGameRead).expect(200),
        expansion.entryId,
        `GET ${COLLECTIONS_PATH} with a key holding read:game`,
      );
      expect(named.game.baseGames).toEqual([{ gameId: base.id, isStandalone: false }]);

      const unnamed = embeddedOnPage(
        await listOwn(collectionOnly).expect(200),
        expansion.entryId,
        `GET ${COLLECTIONS_PATH} with a key holding the collection read alone`,
      );
      expect(unnamed.game.baseGames).toEqual([]);
    });

    it('leaves a soft-deleted base game off a row even for staff, who can still open it by id (#1070)', async () => {
      const admin = await actors.admin();
      const liveBase = await arrangeGame(admin.user.id, Reach.Public, `e2e live base ${token()}`);
      const deletedBase = await arrangeGame(admin.user.id, Reach.Public, `e2e deleted base ${token()}`, {
        deletedAt: new Date(),
      });
      const expansion = await arrangeRow(admin.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.Expansion },
      });
      await arrangeLink(liveBase.id, expansion.gameId);
      await arrangeLink(deletedBase.id, expansion.gameId);

      const admins = embeddedOnPage(
        await listOwn(admin).expect(200),
        expansion.entryId,
        `GET ${COLLECTIONS_PATH} as an admin`,
      );
      expect(admins.game.baseGames).toEqual([{ gameId: liveBase.id, isStandalone: false }]);

      // The control: staff read every game unconditioned, and the admin opens
      // the deleted base game by id. So the read ceiling did not leave it off
      // the row; the liveness test did.
      await request(baseUrl).get(`/api/games/${deletedBase.id}`).set(admin.headers).expect(200);
    });

    it('names the base game on the rows POST, PATCH and DELETE return (#1070)', async () => {
      const owner = await actors.user();
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e base ${token()}`);
      // No entry yet: the POST makes it. A standalone expansion, so the link
      // reads `isStandalone: true`, the add-on's own value (#1391).
      const expansion = await arrangePlatformGame({ game: { contentType: ContentType.StandaloneExpansion } });
      await arrangeLink(base.id, expansion.gameId);
      const expected = [{ gameId: base.id, isStandalone: true }];

      const created = await request(baseUrl)
        .post(COLLECTIONS_PATH)
        .set(owner.headers)
        .send({ platformGameId: expansion.platformGameId, medium: GameMedium.Physical })
        .expect(201);
      expect(embeddedIn(created, `POST ${COLLECTIONS_PATH}`).game.baseGames).toEqual(expected);
      const entryId = readCollectionEnvelope(created, `POST ${COLLECTIONS_PATH}`).collection.id;

      const patched = await request(baseUrl)
        .patch(`${COLLECTIONS_PATH}/${entryId}`)
        .set(owner.headers)
        .send({ favorite: true })
        .expect(200);
      expect(embeddedIn(patched, `PATCH ${COLLECTIONS_PATH}/:id`).game.baseGames).toEqual(expected);

      const removed = await request(baseUrl).delete(`${COLLECTIONS_PATH}/${entryId}`).set(owner.headers).expect(200);
      expect(embeddedIn(removed, `DELETE ${COLLECTIONS_PATH}/:id`).game.baseGames).toEqual(expected);
    });

    // A row shows one platform game, and a DLC on PC adds nothing to a base
    // game the user can only have on the table. The same DLC's Tabletop row
    // is the control: the link is there and the owner can open the base game,
    // so the PC row's empty list is the platform's doing (#1391).
    it('a DLC on PC whose base game is only on Tabletop has no base game on its row (#1391)', async () => {
      const owner = await actors.user();
      const pc = await arrangePcPlatform();
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e tabletop base ${token()}`);
      const onPc = await arrangeRow(owner.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.DLC },
        platformGame: { platformId: pc },
      });
      await arrangeLink(base.id, onPc.gameId);
      const { id: tabletopPlatformGameId } = await db.client.platformGame.create({
        data: { gameId: onPc.gameId, platformId: (await tabletopPlatform(db.client)).id },
        select: { id: true },
      });
      const onTabletop = await db.client.gameCollection.create({
        data: {
          userId: owner.user.id,
          platformGameId: tabletopPlatformGameId,
          medium: GameMedium.Physical,
          reach: Reach.Private,
        },
        select: { id: true },
      });

      for (const platformGame of await embeddedEverywhere(owner, onPc.entryId)) {
        expect(platformGame.game.baseGames).toEqual([]);
      }

      const tabletopRow = embeddedOnPage(
        await listOwn(owner).expect(200),
        onTabletop.id,
        `GET ${COLLECTIONS_PATH} as the owner`,
      );
      expect(tabletopRow.game.baseGames).toEqual([{ gameId: base.id, isStandalone: false }]);
    });

    // The offered-games filters read a row's content type from its platform
    // game where it has one, so a DLC game's platform game that is a base game
    // counts as a base game there, and its row lists no base game of its own.
    // A second DLC with no override, linked to the same base game, is the
    // control (#1391).
    it('a DLC whose platform game is a base game has no base game on its row (#1391)', async () => {
      const owner = await actors.user();
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e base ${token()}`);
      const overridden = await arrangeRow(owner.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.DLC },
        platformGame: { contentType: ContentType.BaseGame },
      });
      const control = await arrangeRow(owner.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.DLC },
      });
      await arrangeLink(base.id, overridden.gameId);
      await arrangeLink(base.id, control.gameId);

      for (const platformGame of await embeddedEverywhere(owner, overridden.entryId)) {
        expect(platformGame.game.baseGames).toEqual([]);
      }

      for (const platformGame of await embeddedEverywhere(owner, control.entryId)) {
        expect(platformGame.game.baseGames).toEqual([{ gameId: base.id, isStandalone: false }]);
      }
    });
  });

  /**
   * The catch-up drain (#1070): `updatedSince` resends a row when the entry
   * changed or a value it embeds did, so a client that pulls only changes
   * still sees a new link or an edited base game.
   *
   * `since` is taken after every row is arranged, and the changes are made
   * after a pause, so each arranged `updatedAt` is strictly before it and each
   * change at or after it. Prisma stamps `updatedAt` with this machine's clock,
   * the one `since` is read from.
   */
  describe('the catch-up drain', () => {
    const drainedRows = async (owner: AuthenticatedActor, since: Date) => {
      const description = `GET ${COLLECTIONS_PATH}?updatedSince as the owner`;
      const response = await request(baseUrl)
        .get(COLLECTIONS_PATH)
        .query({ updatedSince: since.toISOString() })
        .set(owner.headers)
        .expect(200);

      return listCollectionsEnvelope(response, description).collections.map((row) => ({
        id: row.id,
        baseGames: collectionRowPlatformGame(row, description).game.baseGames,
      }));
    };

    const startOfChanges = async () => {
      const since = new Date(Date.now() + 1);
      await setTimeout(10);

      return since;
    };

    it('resends a row when its game gains a link or its base game changes, and not an untouched neighbor (#1070)', async () => {
      const owner = await actors.user();
      const linked = await arrangeRow(owner.user.id, { reach: Reach.Private });
      const linkedBase = await arrangeGame(owner.user.id, Reach.Public, `e2e base ${token()}`);
      await arrangeLink(linkedBase.id, linked.gameId);
      // A standalone expansion, so its new link reads `isStandalone: true` (#1391).
      const unlinked = await arrangeRow(owner.user.id, {
        reach: Reach.Private,
        game: { contentType: ContentType.StandaloneExpansion },
      });
      const untouched = await arrangeRow(owner.user.id, { reach: Reach.Private });

      const since = await startOfChanges();
      await db.client.game.update({ where: { id: linkedBase.id }, data: { title: `e2e renamed base ${token()}` } });
      const newBase = await arrangeGame(owner.user.id, Reach.Public, `e2e new base ${token()}`);
      await arrangeLink(newBase.id, unlinked.gameId);

      const drained = await drainedRows(owner, since);

      // The untouched row is the control: the drain is not every row.
      expect(drained.map((row) => row.id).sort()).toEqual([linked.entryId, unlinked.entryId].sort());
      expect(drained.find((row) => row.id === unlinked.entryId)?.baseGames).toEqual([
        { gameId: newBase.id, isStandalone: true },
      ]);
      expect(drained.map((row) => row.id)).not.toContain(untouched.entryId);
    });

    // Each owned copy's release is embedded too, and a re-import rewrites it
    // in place without touching the entry (#1070, #1231). A removed copy is
    // not on the row, so its release changing resends nothing: the control
    // entry holds the renamed release on a removed copy only.
    it('resends a row when its release changes, and not an untouched neighbor (#1070)', async () => {
      const owner = await actors.user();
      const released = await arrangeRow(owner.user.id, { reach: Reach.Private });
      const untouched = await arrangeRow(owner.user.id, { reach: Reach.Private });
      const { platformGameId } = await platformGameOf(db.client, released.entryId);
      const release = await db.client.gameRelease.create({
        data: { platformGameId, editionKey: `e2e edition ${token()}`, editionName: 'First edition' },
        select: { id: true },
      });
      await db.client.collectionCopy.create({ data: { entryId: released.entryId, releaseId: release.id } });
      // The same platform game in another medium: one owned copy of no
      // edition, and the renamed release on a copy since removed.
      const soldEdition = await db.client.gameCollection.create({
        data: {
          userId: owner.user.id,
          platformGameId,
          medium: GameMedium.Digital,
          reach: Reach.Private,
          copies: {
            create: [{}, { releaseId: release.id, removedAt: new Date(), removeReason: GameRemovalReason.Sold }],
          },
        },
        select: { id: true },
      });

      const since = await startOfChanges();
      await db.client.gameRelease.update({ where: { id: release.id }, data: { editionName: 'Second edition' } });

      const description = `GET ${COLLECTIONS_PATH}?updatedSince as the owner`;
      const drained = listCollectionsEnvelope(
        await request(baseUrl)
          .get(COLLECTIONS_PATH)
          .query({ updatedSince: since.toISOString() })
          .set(owner.headers)
          .expect(200),
        description,
      ).collections;

      // The untouched row and the removed copy's entry are the controls: the
      // drain is not every row, nor every entry that ever held the release.
      expect(drained.map((row) => row.id)).toEqual([released.entryId]);
      expect(drained.map((row) => row.id)).not.toContain(untouched.entryId);
      expect(drained.map((row) => row.id)).not.toContain(soldEdition.id);
      // The resent row carries the release's new name.
      expect(ownerRowCopies(drained[0], description).map((copy) => copy.release?.editionName)).toEqual([
        'Second edition',
      ]);
    });

    // A row lists a base game only once it has a platform game on the row's
    // platform, so that platform game's arrival resends the row (#1391). The
    // first read is the control: the link is there, and the base game is
    // missing from the row only for want of the platform game.
    it("a base game that gains a platform game on the row's platform resends the row through `updatedSince` (#1391)", async () => {
      const owner = await actors.user();
      const pc = await arrangePcPlatform();
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e pc base ${token()}`, { platformIds: [pc] });
      const row = await arrangeRow(owner.user.id, { reach: Reach.Private, game: { contentType: ContentType.DLC } });
      await arrangeLink(base.id, row.gameId);
      const untouched = await arrangeRow(owner.user.id, { reach: Reach.Private });

      expect(
        embeddedIn(await readEntry(owner, row.entryId).expect(200), `GET ${COLLECTIONS_PATH}/:id`).game.baseGames,
      ).toEqual([]);

      const since = await startOfChanges();
      await db.client.platformGame.create({
        data: { gameId: base.id, platformId: (await tabletopPlatform(db.client)).id },
      });

      const drained = await drainedRows(owner, since);

      expect(drained).toEqual([{ id: row.entryId, baseGames: [{ gameId: base.id, isStandalone: false }] }]);
      expect(drained.map((drainedRow) => drainedRow.id)).not.toContain(untouched.entryId);
    });

    // A base game deleted outright takes its link with it (cascade), so no
    // embedded row is left whose `updatedAt` could be tested, and the client
    // keeps the stale id until it reloads in full. Games are hard-deleted
    // (#476); this test pins the gap as recorded on #1070, and a fix there
    // flips it on purpose.
    it('resends nothing when a base game is hard-deleted, the gap #476 records (#1070)', async () => {
      const owner = await actors.user();
      const row = await arrangeRow(owner.user.id, { reach: Reach.Private });
      const base = await arrangeGame(owner.user.id, Reach.Public, `e2e base ${token()}`);
      await arrangeLink(base.id, row.gameId);

      const since = await startOfChanges();
      await db.client.game.delete({ where: { id: base.id } });

      expect(await drainedRows(owner, since)).toEqual([]);
      // The full read is how a client learns the base game is gone.
      expect(
        embeddedIn(await readEntry(owner, row.entryId).expect(200), `GET ${COLLECTIONS_PATH}/:id`).game.baseGames,
      ).toEqual([]);
    });
  });
});
