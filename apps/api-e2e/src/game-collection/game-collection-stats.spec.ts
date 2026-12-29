import { ContentType, GameMedium, PlatformType, Reach } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeCollectionEntry } from './game-collection-fixtures';
import { collectionStatsEnvelope, listCollectionsEnvelope } from './game-collection-wire';

/**
 * `GET /api/users/:userId/game-collections/stats` (#1910) over the real route:
 * how many games and expansions of another user's collection the caller may
 * see. Each number is held to the rows the same caller can list, which is
 * what it claims to count.
 *
 * And `?favorite=` on that list (#1980): the owner's favorites, never one the
 * caller can't see, in the rows or in the total.
 */
describe("another user's collection, counted and filtered", () => {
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

  const listOf = async (caller: Caller, userId: string, query: Record<string, string> = {}) =>
    listCollectionsEnvelope(
      await request(baseUrl)
        .get(`/api/users/${userId}/game-collections`)
        .query({ limit: '100', ...query })
        .set(caller.headers)
        .expect(200),
      'GET /api/users/:userId/game-collections',
    );

  const statsOf = async (caller: Caller, userId: string) =>
    collectionStatsEnvelope(
      await request(baseUrl).get(`/api/users/${userId}/game-collections/stats`).set(caller.headers).expect(200),
      'GET /api/users/:userId/game-collections/stats',
    );

  /** An entry of the owner's, on a game of the content type given. */
  const arrangeEntryOf = async (ownerId: string, reach: Reach, contentType: ContentType) => {
    const id = await arrangeCollectionEntry(db.client, ownerId, reach);
    await db.client.gameCollection.update({
      where: { id },
      data: { platformGame: { update: { game: { update: { contentType } } } } },
    });

    return id;
  };

  /**
   * A `Public` base game, owned physically and digitally, and a `Public`
   * expansion. For friends as well: another base game and a DLC. And a
   * `Private` base game for no one but the owner.
   */
  const arrange = async () => {
    const [owner, friend, stranger] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    await befriend(db.client, friend, owner);
    const ownerId = owner.user.id;

    const publicGame = await arrangeEntryOf(ownerId, Reach.Public, ContentType.BaseGame);
    const { platformGameId } = await db.client.gameCollection.findUniqueOrThrow({ where: { id: publicGame } });
    await db.client.gameCollection.create({
      data: { medium: GameMedium.Digital, platformGameId, reach: Reach.Public, userId: ownerId },
    });
    const publicExpansion = await arrangeEntryOf(ownerId, Reach.Public, ContentType.Expansion);
    const friendsGame = await arrangeEntryOf(ownerId, Reach.Friends, ContentType.BaseGame);
    await arrangeEntryOf(ownerId, Reach.Friends, ContentType.DLC);
    const privateGame = await arrangeEntryOf(ownerId, Reach.Private, ContentType.BaseGame);

    return { friend, friendsGame, owner, ownerId, privateGame, publicExpansion, publicGame, stranger };
  };

  it('counts for each viewer the games and expansions they can list (#1910)', async () => {
    const { friend, owner, ownerId, stranger } = await arrange();

    // One game is owned in two mediums, so each viewer lists an entry more
    // than they are given games and expansions.
    for (const [caller, entries, expected] of [
      [stranger, 3, { games: 1, expansions: 1 }],
      [friend, 5, { games: 2, expansions: 2 }],
      [owner, 6, { games: 3, expansions: 2 }],
    ] as const) {
      const stats = await statsOf(caller, ownerId);
      const { collections, total } = await listOf(caller, ownerId);

      expect(stats).toEqual(expected);
      expect(total).toBe(entries);
      expect(stats.games + stats.expansions).toBe(new Set(collections.map((row) => row.platformGameId)).size);
    }
  });

  // One platform can sell as a game what another has as an add-on, so the
  // game is an expansion only once every platform it is owned on says so.
  it('counts a game owned on two platforms once, as a game until both have it as an add-on (#1910)', async () => {
    const [owner, stranger] = await Promise.all([actors.user(), actors.user()]);
    const ownerId = owner.user.id;
    const id = await arrangeEntryOf(ownerId, Reach.Public, ContentType.DLC);
    expect(await statsOf(stranger, ownerId)).toEqual({ games: 0, expansions: 1 });

    const { platformGame } = await db.client.gameCollection.findUniqueOrThrow({
      where: { id },
      select: { platformGame: { select: { gameId: true } } },
    });
    const slug = `e2e-${randomUUID()}`;
    const platform = await db.client.platform.create({
      data: { name: slug, platformType: PlatformType.PC, slug },
      select: { id: true },
    });
    const { id: platformGameId } = await db.client.platformGame.create({
      data: { contentType: ContentType.BaseGame, gameId: platformGame.gameId, platformId: platform.id },
      select: { id: true },
    });
    await db.client.gameCollection.create({
      data: { medium: GameMedium.Digital, platformGameId, reach: Reach.Public, userId: ownerId },
    });

    expect((await listOf(stranger, ownerId)).total).toBe(2);
    expect(await statsOf(stranger, ownerId)).toEqual({ games: 1, expansions: 0 });

    await db.client.platformGame.update({ where: { id: platformGameId }, data: { contentType: null } });

    expect(await statsOf(stranger, ownerId)).toEqual({ games: 0, expansions: 1 });
  });

  it('leaves a removed entry out (#1910)', async () => {
    const { ownerId, publicExpansion, stranger } = await arrange();
    expect(await statsOf(stranger, ownerId)).toEqual({ games: 1, expansions: 1 });

    await db.client.gameCollection.update({ where: { id: publicExpansion }, data: { deletedAt: new Date() } });

    expect(await statsOf(stranger, ownerId)).toEqual({ games: 1, expansions: 0 });
  });

  it('answers zeros for a closed profile, and for an id that names no user (#1909, #1910)', async () => {
    const { ownerId, stranger } = await arrange();
    expect(await statsOf(stranger, ownerId)).toEqual({ games: 1, expansions: 1 });

    await db.client.userProfile.update({ where: { userId: ownerId }, data: { reach: Reach.Private } });

    expect(await statsOf(stranger, ownerId)).toEqual({ games: 0, expansions: 0 });
    expect(await statsOf(stranger, 'no-such-user')).toEqual({ games: 0, expansions: 0 });
  });

  // The total is over the caller's own rows, so a favorite they may not see
  // doesn't show in it.
  it("lists the owner's favorites the caller may see, and counts no other (#1980)", async () => {
    const { friend, friendsGame, ownerId, privateGame, publicExpansion, publicGame, stranger } = await arrange();
    const notFavorite = await listOf(stranger, ownerId, { favorite: 'true' });
    expect(notFavorite.total).toBe(0);

    await db.client.gameCollection.updateMany({
      where: { id: { in: [friendsGame, privateGame, publicGame] } },
      data: { favorite: true },
    });

    const asStranger = await listOf(stranger, ownerId, { favorite: 'true' });
    expect(asStranger.collections.map(({ id }) => id)).toEqual([publicGame]);
    expect(asStranger.total).toBe(1);

    const asFriend = await listOf(friend, ownerId, { favorite: 'true' });
    expect(asFriend.collections.map(({ id }) => id).sort()).toEqual([friendsGame, publicGame].sort());
    expect(asFriend.total).toBe(2);

    // `false` asks for the entries marked so, not for every unmarked one, as
    // on the caller's own list.
    await db.client.gameCollection.update({ where: { id: publicExpansion }, data: { favorite: false } });
    const marked = await listOf(stranger, ownerId, { favorite: 'false' });
    expect(marked.collections.map(({ id }) => id)).toEqual([publicExpansion]);
    expect(marked.total).toBe(1);

    // The filter narrows a closed profile's empty page; it opens nothing.
    await db.client.userProfile.update({ where: { userId: ownerId }, data: { reach: Reach.Private } });
    const closed = await listOf(stranger, ownerId, { favorite: 'true' });
    expect(closed.collections).toEqual([]);
    expect(closed.total).toBe(0);
  });
});
