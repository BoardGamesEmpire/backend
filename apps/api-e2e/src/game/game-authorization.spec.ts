import type { DatabaseService } from '@bge/database';
import { FriendshipStatus, GameMedium, Reach } from '@bge/database';
import { ServiceAccountService } from '@bge/services';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { arrangeExtendedNetwork, arrangeFriendship, befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { arrangeNote, arrangePlay } from '../database/play-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { gameEnvelope, gamePlatformGames, listGamesEnvelope, localSearchGameIds } from './game-wire';

/**
 * Who may read and change a game (#472, #491), against real rows.
 *
 * A game carries a reach its creator chooses. A Public game is everyone's
 * to read; a Friends one is its creator's and their friends'; a Private one is
 * its creator's. Staff read each by id through `read:public_content`, and the
 * Owner through `manage:all`. The list and the search show every acting user
 * the same set: the Public games, their own, their friends' that reach
 * friends, and their friends of friends' that reach friends of friends,
 * unless a block stands between them and the creator (#513, #809, #496).
 * Before #472 `read:game` carried no condition, so every signed-in user read
 * every private game; before #491 the create and update DTOs declared the
 * field under the wrong name, so no private game could be made through the
 * API at all.
 *
 * Every denial below is paired with a control on the same row or the same
 * route, so it cannot pass because the row was unreadable to everyone or the
 * route answered nothing.
 */
describe('game authorization', () => {
  const baseUrl = requireBaseUrl(process.env);
  const GAMES_PATH = '/api/games';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const listGames = (actor: AuthenticatedActor) => request(baseUrl).get(GAMES_PATH).set(actor.headers);

  const readGame = (actor: AuthenticatedActor, id: string) =>
    request(baseUrl).get(`${GAMES_PATH}/${id}`).set(actor.headers);

  const createGame = (actor: AuthenticatedActor, body: Record<string, unknown>) =>
    request(baseUrl).post(GAMES_PATH).set(actor.headers).send(body);

  const updateGame = (actor: AuthenticatedActor, id: string, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${GAMES_PATH}/${id}`).set(actor.headers).send(body);

  // External gateways are left out: this suite runs no coordinator, and the
  // local half is the one that reads the Game table.
  const searchGames = (actor: AuthenticatedActor, query: string) =>
    request(baseUrl).get(`${GAMES_PATH}/search`).query({ query, includeExternal: false }).set(actor.headers);

  const listedIds = async (actor: AuthenticatedActor, who: string) =>
    listGamesEnvelope(await listGames(actor).expect(200), `GET /api/games as ${who}`).games.map((game) => game.id);

  const searchedIds = async (actor: AuthenticatedActor, query: string, who: string) =>
    localSearchGameIds(await searchGames(actor, query).expect(200), `GET /api/games/search as ${who}`);

  const arrangeGame = (createdById: string, reach: Reach, title = `e2e game ${randomUUID().slice(0, 8)}`) =>
    db.client.game.create({ data: { title, reach, createdById }, select: { id: true } });

  /**
   * A game as an import leaves it: owned by the service account and Public.
   * The account is ensured the way the import path ensures it, rather than
   * waited for: provisioning creates it only after the Owner's roles land.
   */
  const arrangeImportedGame = async () => {
    const serviceAccount = await new ServiceAccountService(db.client as unknown as DatabaseService).resolveOrEnsure();

    return arrangeGame(serviceAccount.id, Reach.Public);
  };

  const reachOf = async (id: string) =>
    (await db.client.game.findUniqueOrThrow({ where: { id }, select: { reach: true } })).reach;

  describe('reading a game', () => {
    it('serves a private game to its creator and to no other user, by id and in the list', async () => {
      const creator = await actors.user();
      const other = await actors.user();

      const privateGame = await arrangeGame(creator.user.id, Reach.Private);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public);

      expect((await listedIds(creator, 'the creator')).sort()).toEqual([privateGame.id, publicGame.id].sort());
      await readGame(creator, privateGame.id).expect(200);

      // The control: the other user reads the creator's Public game, so the
      // denials after it are about the private row, not the route.
      expect(await listedIds(other, 'another user')).toEqual([publicGame.id]);
      await readGame(other, publicGame.id).expect(200);

      // The game is there and the caller may not see it: 403, as for households.
      await readGame(other, privateGame.id).expect(403);
    });

    it('lists staff no stranger’s private game, while each still reads it by id', async () => {
      const [serverOwner, admin, moderator, creator, plainUser] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
        actors.user(),
      ]);

      const privateGame = await arrangeGame(creator.user.id, Reach.Private);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public);

      const staff = [
        ['an admin', admin],
        ['a moderator', moderator],
        ["the server's Owner", serverOwner],
      ] as const;

      // The control. Admin and Moderator read the stranger's private game
      // through `read:public_content`, and the Owner through `manage:all`. A
      // plain user is refused the same game, so the reads come from the staff
      // grants and not from the game being open to everyone.
      for (const [who, actor] of staff) {
        const read = await readGame(actor, privateGame.id).expect(200);
        expect(gameEnvelope(read, `GET /api/games/:id as ${who}`).game.id).toBe(privateGame.id);
      }

      await readGame(plainUser, privateGame.id).expect(403);

      // The list is the Public games and the caller's own, whoever asks
      // (#513). Before, it was everything the caller could read by id.
      for (const [who, actor] of staff) {
        const page = listGamesEnvelope(await listGames(actor).expect(200), `GET /api/games as ${who}`);
        expect(page.games.map((game) => game.id)).toEqual([publicGame.id]);
        expect(page.total).toBe(1);
      }
    });

    it('serves an anonymous user a Public game by id, in the list and in search, with its platform games, and refuses a Private one (#1076)', async () => {
      // `AnonymousUser` holds `read:game:public` and `read:platform_game:public`
      // (#1076), so an anonymous user reads the Public games and no others. It
      // signs in before any row exists (#256 ordering rule).
      const anonymousUser = await actors.anonymous();
      const creator = await actors.user();
      const token = randomUUID().slice(0, 8);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public, `e2e anonymous public ${token}`);
      const privateGame = await arrangeGame(creator.user.id, Reach.Private, `e2e anonymous private ${token}`);
      const tabletop = await tabletopPlatform(db.client);
      const platformGame = await db.client.platformGame.create({
        data: { gameId: publicGame.id, platformId: tabletop.id },
        select: { id: true },
      });

      const platformGames = gamePlatformGames(
        await readGame(anonymousUser, publicGame.id).expect(200),
        'GET /api/games/:id as an anonymous user',
      );
      expect(platformGames.map((row) => row.id)).toEqual([platformGame.id]);

      // The Public game on the same routes is the control for each refusal.
      const listed = await listedIds(anonymousUser, 'an anonymous user');
      expect(listed).toContain(publicGame.id);
      expect(listed).not.toContain(privateGame.id);
      const searched = await searchedIds(anonymousUser, token, 'an anonymous user');
      expect(searched).toContain(publicGame.id);
      expect(searched).not.toContain(privateGame.id);

      await readGame(anonymousUser, privateGame.id).expect(403);
    });

    it('refuses an anonymous user a search that asks the DataGateways, while the same search of the game catalog alone is served (#1076)', async () => {
      // Asking the DataGateways sends the query upstream on the server's
      // credentials, and `includeExternal` defaults to true, so the default
      // search is refused rather than run on the game catalog alone unannounced.
      const anonymousUser = await actors.anonymous();
      const creator = await actors.user();
      const token = randomUUID().slice(0, 8);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public, `e2e anonymous search ${token}`);

      // The control: the same query, the game catalog alone.
      expect(await searchedIds(anonymousUser, token, 'an anonymous user')).toContain(publicGame.id);

      await request(baseUrl).get(`${GAMES_PATH}/search`).query({ query: token }).set(anonymousUser.headers).expect(403);
      await request(baseUrl)
        .get(`${GAMES_PATH}/search`)
        .query({ query: token, includeLocal: false, includeExternal: true })
        .set(anonymousUser.headers)
        .expect(403);
    });
  });

  describe("a friend's game", () => {
    it('serves a friend a Friends game by id, in the list and in search, and refuses a stranger all three', async () => {
      const creator = await actors.user();
      const friend = await actors.user();
      const stranger = await actors.user();
      await befriend(db.client, friend, creator);
      const token = randomUUID().slice(0, 8);
      const game = await arrangeGame(creator.user.id, Reach.Friends, `e2e friends ${token}`);

      await readGame(friend, game.id).expect(200);
      expect(await listedIds(friend, 'a friend')).toContain(game.id);
      expect(await searchedIds(friend, token, 'a friend')).toContain(game.id);

      // The control for the list and the search is the friend's hits above:
      // the same routes, the same row.
      await readGame(stranger, game.id).expect(403);
      expect(await listedIds(stranger, 'a stranger')).not.toContain(game.id);
      expect(await searchedIds(stranger, token, 'a stranger')).not.toContain(game.id);
    });

    // Which friendships admit a friend (#294). An accepted friend of the same
    // creator reads and is listed the same game first, so the refusal is the
    // friendship's state and not the game.
    it.each([
      ['a pending request from the viewer', FriendshipStatus.Pending, 'viewer'],
      ['a pending request from the creator', FriendshipStatus.Pending, 'creator'],
      ['a block by the viewer', FriendshipStatus.Blocked, 'viewer'],
      ['a block by the creator', FriendshipStatus.Blocked, 'creator'],
    ] as const)('refuses a Friends game, by id and in the list, over %s', async (_case, status, requester) => {
      const [creator, viewer, acceptedFriend] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      await befriend(db.client, acceptedFriend, creator);
      const [from, to] = requester === 'viewer' ? [viewer, creator] : [creator, viewer];
      await arrangeFriendship(db.client, from, to, status);
      const game = await arrangeGame(creator.user.id, Reach.Friends);

      await readGame(acceptedFriend, game.id).expect(200);
      expect(await listedIds(acceptedFriend, 'an accepted friend')).toContain(game.id);

      await readGame(viewer, game.id).expect(403);
      expect(await listedIds(viewer, 'the viewer')).not.toContain(game.id);
    });

    // Two viewers reach the creator through the same friend, so the blocked
    // one's refusal is the block and nothing else (#496).
    it('admits a friend of a friend to a FriendsOfFriends game, by id and in the list, and refuses one the creator has blocked (#496)', async () => {
      const [creator, sharedFriend, viewer, blockedViewer] = await Promise.all(
        Array.from({ length: 4 }, () => actors.user()),
      );
      await befriend(db.client, sharedFriend, creator);
      await befriend(db.client, viewer, sharedFriend);
      await befriend(db.client, blockedViewer, sharedFriend);
      await arrangeFriendship(db.client, creator, blockedViewer, FriendshipStatus.Blocked);
      const token = randomUUID().slice(0, 8);
      const game = await arrangeGame(creator.user.id, Reach.FriendsOfFriends, `e2e friends of friends ${token}`);

      // A direct friend reads it through the friends rule.
      await readGame(sharedFriend, game.id).expect(200);
      expect(await listedIds(sharedFriend, 'a friend')).toContain(game.id);

      await readGame(viewer, game.id).expect(200);
      expect(await listedIds(viewer, 'a friend of a friend')).toContain(game.id);
      expect(await searchedIds(viewer, token, 'a friend of a friend')).toContain(game.id);

      await readGame(blockedViewer, game.id).expect(403);
      expect(await listedIds(blockedViewer, 'a friend of a friend the creator blocked')).not.toContain(game.id);
      expect(await searchedIds(blockedViewer, token, 'a friend of a friend the creator blocked')).not.toContain(
        game.id,
      );
    });

    // Either of the two may have placed the block (#496). A friend of the same
    // friend reads and is listed the game first.
    it.each(['creator', 'viewer'] as const)(
      'refuses a friend of a friend a FriendsOfFriends game, by id and in the list, when the %s placed a block',
      async (blocker) => {
        const [creator, sharedFriend, viewer, control] = await Promise.all(
          Array.from({ length: 4 }, () => actors.user()),
        );
        await befriend(db.client, sharedFriend, creator);
        await befriend(db.client, viewer, sharedFriend);
        await befriend(db.client, control, sharedFriend);
        const [from, to] = blocker === 'creator' ? [creator, viewer] : [viewer, creator];
        await arrangeFriendship(db.client, from, to, FriendshipStatus.Blocked);
        const game = await arrangeGame(creator.user.id, Reach.FriendsOfFriends);

        await readGame(control, game.id).expect(200);
        expect(await listedIds(control, 'a friend of a friend')).toContain(game.id);

        await readGame(viewer, game.id).expect(403);
        expect(await listedIds(viewer, 'the viewer')).not.toContain(game.id);
      },
    );

    // Only accepted friendships link, on either step, and a block between the
    // viewer and the friend they share leaves no path at all (#496). A viewer
    // linked through another friend reads and is listed the game first.
    it.each([
      ['a pending request between the creator and the friend', 'first', FriendshipStatus.Pending],
      ['a declined request between the friend and the viewer', 'second', FriendshipStatus.Declined],
      ['a block between the viewer and the friend', 'second', FriendshipStatus.Blocked],
    ] as const)('refuses a FriendsOfFriends game, by id and in the list, over %s', async (_case, step, status) => {
      const [creator, sharedFriend, viewer, otherFriend, control] = await Promise.all(
        Array.from({ length: 5 }, () => actors.user()),
      );
      await befriend(db.client, otherFriend, creator);
      await befriend(db.client, control, otherFriend);
      if (step === 'first') {
        await arrangeFriendship(db.client, creator, sharedFriend, status);
        await befriend(db.client, viewer, sharedFriend);
      } else {
        await befriend(db.client, sharedFriend, creator);
        await arrangeFriendship(db.client, viewer, sharedFriend, status);
      }

      const game = await arrangeGame(creator.user.id, Reach.FriendsOfFriends);

      await readGame(control, game.id).expect(200);
      expect(await listedIds(control, 'a friend of a friend')).toContain(game.id);

      await readGame(viewer, game.id).expect(403);
      expect(await listedIds(viewer, 'the viewer')).not.toContain(game.id);
    });

    // The extended network rows stand in for the friendships the worker job reads
    // (#497). Two readers sit three steps from the creator, so the blocked
    // one's refusal is the block, which the permissions read from the
    // friendships before any job runs. A direct friend with no extended network row
    // reads it through the friends permission.
    it('admits a reader three steps away to an ExtendedNetwork game, by id, in the list and in search, and refuses one the creator has blocked (#497)', async () => {
      const [creator, friend, viewer, blockedViewer, stranger] = await Promise.all(
        Array.from({ length: 5 }, () => actors.user()),
      );
      await befriend(db.client, friend, creator);
      await arrangeExtendedNetwork(db.client, creator, viewer, 3);
      await arrangeExtendedNetwork(db.client, creator, blockedViewer, 3);
      await arrangeFriendship(db.client, creator, blockedViewer, FriendshipStatus.Blocked);
      const token = randomUUID().slice(0, 8);
      const game = await arrangeGame(creator.user.id, Reach.ExtendedNetwork, `e2e extended network ${token}`);

      await readGame(friend, game.id).expect(200);
      expect(await listedIds(friend, 'a friend')).toContain(game.id);

      await readGame(viewer, game.id).expect(200);
      expect(await listedIds(viewer, 'a reader three steps away')).toContain(game.id);
      expect(await searchedIds(viewer, token, 'a reader three steps away')).toContain(game.id);

      for (const [who, actor] of [
        ['a reader three steps away whom the creator blocked', blockedViewer],
        ['a stranger', stranger],
      ] as const) {
        await readGame(actor, game.id).expect(403);
        expect(await listedIds(actor, who)).not.toContain(game.id);
        expect(await searchedIds(actor, token, who)).not.toContain(game.id);
      }
    });

    // Each wider rung keeps to its own permissions: friends of friends are
    // read from the friendships, and the extended network rows open only the extended
    // network's rung (#497).
    it('refuses a FriendsOfFriends game to a reader only the extended network table puts three steps away (#497)', async () => {
      const [creator, viewer] = await Promise.all([actors.user(), actors.user()]);
      await arrangeExtendedNetwork(db.client, creator, viewer, 3);
      const friendsOfFriendsGame = await arrangeGame(creator.user.id, Reach.FriendsOfFriends);
      const extendedNetworkGame = await arrangeGame(creator.user.id, Reach.ExtendedNetwork);

      // The control: the same reader reads the wider rung's game.
      await readGame(viewer, extendedNetworkGame.id).expect(200);

      await readGame(viewer, friendsOfFriendsGame.id).expect(403);
      expect(await listedIds(viewer, 'a reader three steps away')).not.toContain(friendsOfFriendsGame.id);
    });

    // The list names the friendship itself, so staff, who read every game,
    // are still listed only their own friends' games.
    it('lists staff no stranger’s Friends game, while each still reads it by id', async () => {
      const [serverOwner, admin, moderator, creator, plainUser] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
        actors.user(),
      ]);

      const friendsGame = await arrangeGame(creator.user.id, Reach.Friends);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public);

      const staff = [
        ['an admin', admin],
        ['a moderator', moderator],
        ["the server's Owner", serverOwner],
      ] as const;

      for (const [who, actor] of staff) {
        await readGame(actor, friendsGame.id).expect(200);
        expect(await listedIds(actor, who)).toEqual([publicGame.id]);
      }

      // The control: a plain user is refused the same game, so the staff
      // reads come from the staff grants.
      await readGame(plainUser, friendsGame.id).expect(403);
    });

    it('lists staff their own friends’ Friends games', async () => {
      const [serverOwner, admin, moderator, creator] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
      ]);

      const staff = [
        ['an admin', admin],
        ['a moderator', moderator],
        ["the server's Owner", serverOwner],
      ] as const;

      await Promise.all(staff.map(([, actor]) => befriend(db.client, actor, creator)));
      const friendsGame = await arrangeGame(creator.user.id, Reach.Friends);

      for (const [who, actor] of staff) {
        expect(await listedIds(actor, who)).toContain(friendsGame.id);
      }
    });
  });

  describe('creating a game', () => {
    it('keeps the reach it was sent, so a private game is its creator’s alone', async () => {
      const creator = await actors.user();
      const other = await actors.user();

      const created = await createGame(creator, { title: 'Private prototype', reach: Reach.Private }).expect(201);
      const { game } = gameEnvelope(created, 'POST /api/games');

      expect(game.reach).toBe(Reach.Private);
      expect(game.createdById).toBe(creator.user.id);

      await readGame(creator, game.id).expect(200);
      await readGame(other, game.id).expect(403);
    });

    it('keeps Friends when a game is created with it', async () => {
      const creator = await actors.user();

      const created = await createGame(creator, { title: 'Friends prototype', reach: Reach.Friends }).expect(201);
      const { game } = gameEnvelope(created, 'POST /api/games with reach Friends');

      expect(game.reach).toBe(Reach.Friends);
      expect(await reachOf(game.id)).toBe(Reach.Friends);
    });

    it('creates a FriendsOfFriends game (#496)', async () => {
      const creator = await actors.user();

      const created = await createGame(creator, { title: 'Tiered prototype', reach: Reach.FriendsOfFriends }).expect(
        201,
      );
      const { game } = gameEnvelope(created, 'POST /api/games with reach FriendsOfFriends');

      expect(game.reach).toBe(Reach.FriendsOfFriends);
      expect(await reachOf(game.id)).toBe(Reach.FriendsOfFriends);
    });

    // The request body accepts the rung, and a reader the extended network table puts
    // three steps from the creator reads the game it made (#497).
    it('creates an ExtendedNetwork game, which a reader three steps away reads (#497)', async () => {
      const [creator, viewer, stranger] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      await arrangeExtendedNetwork(db.client, creator, viewer, 3);

      const created = await createGame(creator, { title: 'Extended prototype', reach: Reach.ExtendedNetwork }).expect(
        201,
      );
      const { game } = gameEnvelope(created, 'POST /api/games with reach ExtendedNetwork');

      expect(game.reach).toBe(Reach.ExtendedNetwork);
      expect(await reachOf(game.id)).toBe(Reach.ExtendedNetwork);
      await readGame(viewer, game.id).expect(200);
      await readGame(stranger, game.id).expect(403);
    });

    it('refuses Household with 400, which is no longer a reach (#808)', async () => {
      const creator = await actors.user();

      await createGame(creator, { title: 'Household prototype', reach: 'Household' }).expect(400);
    });

    it('refuses the old `visible` field with 400 rather than failing inside Prisma', async () => {
      // #491: the DTO declared `visible`, which is not a Game column, so the
      // spread into `game.create` failed as a 500.
      const creator = await actors.user();

      await createGame(creator, { title: 'Misnamed prototype', visible: Reach.Private }).expect(400);
    });

    it('refuses an explicit null reach with 400 on create and on update', async () => {
      // The column is not nullable, so a null that got past validation would
      // fail inside Prisma as a 500.
      const creator = await actors.user();
      const game = await arrangeGame(creator.user.id, Reach.Public);

      await createGame(creator, { title: 'Null prototype', reach: null }).expect(400);
      await updateGame(creator, game.id, { reach: null }).expect(400);
      expect(await reachOf(game.id)).toBe(Reach.Public);
    });
  });

  describe('updating a game', () => {
    it('lets the creator make their game private, and refuses anyone else with 403', async () => {
      const creator = await actors.user();
      const other = await actors.user();

      const game = await arrangeGame(creator.user.id, Reach.Public);

      await updateGame(other, game.id, { reach: Reach.Private }).expect(403);
      expect(await reachOf(game.id)).toBe(Reach.Public);

      await updateGame(creator, game.id, { reach: Reach.Private }).expect(200);
      expect(await reachOf(game.id)).toBe(Reach.Private);

      await readGame(other, game.id).expect(403);
    });

    it.each([Reach.Private, Reach.Friends])(
      'refuses to narrow an imported game to %s, even for an admin',
      async (reach) => {
        // Re-import never rewrites reach, so an imported game narrowed here
        // would stay narrowed for good.
        const admin = await actors.admin();
        const user = await actors.user();
        const imported = await arrangeImportedGame();

        await updateGame(admin, imported.id, { reach }).expect(400);
        expect(await reachOf(imported.id)).toBe(Reach.Public);

        // The control: the admin may edit the game, just not narrow it.
        await updateGame(admin, imported.id, { title: 'Renamed import' }).expect(200);

        // A user who may not edit it at all hears that, not the rule above.
        await updateGame(user, imported.id, { reach }).expect(403);
      },
    );
  });

  describe('deleting a game', () => {
    const deleteGame = (actor: AuthenticatedActor, id: string) =>
      request(baseUrl).delete(`${GAMES_PATH}/${id}`).set(actor.headers);

    /** A game with a live copy in `collectorId`'s collection. */
    const arrangeCollectedGame = async (createdById: string, collectorId: string) => {
      const game = await arrangeGame(createdById, Reach.Public);
      const platformGame = await db.client.platformGame.create({
        data: { gameId: game.id, platformId: (await tabletopPlatform(db.client)).id },
        select: { id: true },
      });
      await db.client.gameCollection.create({
        data: { userId: collectorId, platformGameId: platformGame.id, medium: GameMedium.Physical },
      });

      return game;
    };

    // Copies in other users' collections are not the caller's to see, so a
    // caller holding only `delete:game:own` hears 403 for someone else's game
    // whatever the collections hold, as `updateGame` does (#1769).
    it('answers 403, not 400, to a caller who may not delete a game that sits in a collection (#1769)', async () => {
      const [creator, collector, other] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      const game = await arrangeCollectedGame(creator.user.id, collector.user.id);

      await deleteGame(other, game.id).expect(403);

      // The control: the creator may delete it, and hears the in-collection rule.
      await deleteGame(creator, game.id).expect(400);
      expect(await db.client.game.count({ where: { id: game.id } })).toBe(1);
    });

    // A private note outlives its play, and nobody but its author can find it.
    // So the refusal names the kinds of record that keep a game, and not which
    // one does.
    it('answers 409 GAME_IN_USE while a play or a play note names the game, and keeps the note (#2011)', async () => {
      const [admin, author] = await Promise.all([actors.admin(), actors.user()]);
      const playId = await arrangePlay(db.client, { people: [{ userId: author.user.id, accepted: true }] });
      const noteId = await arrangeNote(db.client, { authorId: author.user.id, playId });
      const { gameId } = await db.client.platformGame.findFirstOrThrow({
        where: { plays: { some: { id: playId } } },
        select: { gameId: true },
      });
      const expectInUse = async () => {
        const { body } = await deleteGame(admin, gameId).expect(409);
        expect(body).toMatchObject({ statusCode: 409, code: 'GAME_IN_USE' });
      };

      await expectInUse();

      await db.client.play.delete({ where: { id: playId } });
      await expectInUse();
      expect(await db.client.playNote.count({ where: { id: noteId } })).toBe(1);

      // The control: the note was all that kept it.
      await db.client.playNote.delete({ where: { id: noteId } });
      await deleteGame(admin, gameId).expect(200);
    });

    it('answers 404 for an id no game has', async () => {
      const user = await actors.user();

      await deleteGame(user, randomUUID()).expect(404);
    });
  });

  describe('contributing media to a game', () => {
    const contribute = (actor: AuthenticatedActor, mediaObjectId: string, gameId: string) =>
      request(baseUrl)
        .post(`/api/media/${mediaObjectId}/contribute`)
        .set(actor.headers)
        .send({ subjectType: 'Game', subjectId: gameId });

    /** A stored image the contributor owns; a contribution never reads the bytes. */
    const arrangeOwnedImage = (ownerId: string) =>
      db.client.mediaObject.create({
        data: {
          ownerId,
          uploaderId: ownerId,
          driverSlug: 'e2e',
          driverKey: `e2e/${randomUUID()}`,
          sizeBytes: 1n,
          mimeType: 'image/png',
          checksum: 'e2e',
        },
        select: { id: true },
      });

    it('refuses a contribution to a private game its contributor cannot read', async () => {
      // With approval off, a contribution attaches with no reviewer in between,
      // so read is checked when it is made, whatever the setting.
      const creator = await actors.user();
      const other = await actors.user();
      const privateGame = await arrangeGame(creator.user.id, Reach.Private);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public);
      const image = await arrangeOwnedImage(other.user.id);

      // An auto-approved contribution hands the media to the service account.
      await new ServiceAccountService(db.client as unknown as DatabaseService).resolveOrEnsure();

      await contribute(other, image.id, privateGame.id).expect(403);
      expect(await db.client.mediaContribution.count({ where: { mediaObjectId: image.id } })).toBe(0);

      // The control: the same media, the same route, a game the contributor reads.
      await contribute(other, image.id, publicGame.id).expect(201);
    });
  });

  describe('searching games', () => {
    it('finds a private game for its creator only', async () => {
      const creator = await actors.user();
      const other = await actors.user();

      const token = randomUUID().slice(0, 8);
      const privateGame = await arrangeGame(creator.user.id, Reach.Private, `Search ${token} private`);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public, `Search ${token} public`);

      expect((await searchedIds(creator, token, 'the creator')).slice().sort()).toEqual(
        [privateGame.id, publicGame.id].sort(),
      );

      // The control is the Public hit: the search ran and matched for this user.
      expect(await searchedIds(other, token, 'another user')).toEqual([publicGame.id]);
    });

    it('finds an admin a stranger’s Public game and not their private one', async () => {
      const creator = await actors.user();
      const admin = await actors.admin();

      const token = randomUUID().slice(0, 8);
      const privateGame = await arrangeGame(creator.user.id, Reach.Private, `Search ${token} private`);
      const publicGame = await arrangeGame(creator.user.id, Reach.Public, `Search ${token} public`);

      // The admin reads the private game by id, so the search leaving it out
      // is the search's scope (#513), not a missing grant.
      await readGame(admin, privateGame.id).expect(200);

      // The control is the Public hit: the search ran and matched for the admin.
      expect(await searchedIds(admin, token, 'an admin')).toEqual([publicGame.id]);
    });
  });
});
