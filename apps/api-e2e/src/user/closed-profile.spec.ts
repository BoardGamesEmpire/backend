import { Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { befriend, createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { createEventClient } from '../event/event-request';
import { listEventsEnvelope } from '../event/event-wire';
import { arrangeCollectionEntry } from '../game-collection/game-collection-fixtures';
import { listCollectionsEnvelope, readCollectionEnvelope } from '../game-collection/game-collection-wire';
import { gamePoolEnvelope, listEnvelope } from '../household/household-wire';
import { arrangeList } from '../list/list-fixtures';
import { listsEnvelope } from '../list/list-wire';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { userProfile } from './user-wire';

/**
 * The routes addressed under a user, while that user's profile is closed to
 * the caller (#1909): their collection, households, events and lists all
 * answer an empty page, whatever the rows' own reach.
 *
 * Closed describes the two people, so sharing a household doesn't open it and
 * neither do staff permissions. What the caller reads elsewhere, such as the
 * household's own pages or an entry by id, stays readable.
 *
 * Every row here is one the caller can read, and each test lists it while the
 * profile is open first, so an empty page is the profile's doing and not the
 * row's.
 */
describe("a closed profile's collection, households, events and lists (#1909)", () => {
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

  const { createdEventId } = createEventClient(baseUrl);

  const read = (caller: Caller, path: string) => request(baseUrl).get(path).query({ limit: 100 }).set(caller.headers);

  const setReach = (user: SessionActor, reach: Reach) =>
    db.client.userProfile.update({ where: { userId: user.user.id }, data: { reach } });

  /** The four routes, each with the ids and total of the page `caller` gets. */
  const ROUTES = {
    collection: async (caller: Caller, userId: string) => {
      const answer = await read(caller, `/api/users/${userId}/game-collections`).expect(200);
      const { collections, total } = listCollectionsEnvelope(answer, 'GET /api/users/:userId/game-collections');

      return { ids: collections.map(({ id }) => id), total };
    },
    households: async (caller: Caller, userId: string) => {
      const answer = await read(caller, `/api/users/${userId}/households`).expect(200);
      const { households, pagination } = listEnvelope(answer, 'GET /api/users/:id/households');

      return { ids: households.map(({ id }) => id), total: pagination.total };
    },
    events: async (caller: Caller, userId: string) => {
      const answer = await read(caller, `/api/users/${userId}/events`).expect(200);
      const { events, total } = listEventsEnvelope(answer, 'GET /api/users/:userId/events');

      return { ids: events.map(({ id }) => id), total };
    },
    lists: async (caller: Caller, userId: string) => {
      const answer = await read(caller, `/api/users/${userId}/lists`).expect(200);
      const { lists, total } = listsEnvelope(answer, 'GET /api/users/:userId/lists');

      return { ids: lists.map(({ id }) => id), total };
    },
  };

  type Route = keyof typeof ROUTES;
  const ROUTE_NAMES: readonly Route[] = ['collection', 'households', 'events', 'lists'];

  const EMPTY = { ids: [], total: 0 };

  /**
   * An owner with a `Public` profile, and one row of each kind. The entry,
   * event and list are `Public`. The household is read by its members, so the
   * co-member is who can list it.
   */
  const arrange = async () => {
    const [owner, coMember, stranger] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    const { household } = await actors.householdWithMembers({
      owner,
      members: [{ actor: coMember, role: SystemRole.HouseholdMember }],
    });
    const entryId = await arrangeCollectionEntry(db.client, owner.user.id, Reach.Public);
    const list = await arrangeList(db.client, owner.user.id, { reach: Reach.Public });
    const startDate = new Date(Date.now() + 4 * 3_600_000).toISOString();
    const eventId = await createdEventId(owner, { reach: Reach.Public, occurrences: [{ startDate }] });

    const rowOf: Record<Route, string> = {
      collection: entryId,
      events: eventId,
      households: household.id,
      lists: list.id,
    };

    return { coMember, entryId, householdId: household.id, owner, rowOf, stranger };
  };

  it.each(ROUTE_NAMES)(
    'lists nothing of the %s once the profile is Private, and the owner still does',
    async (route) => {
      const { coMember, owner, rowOf, stranger } = await arrange();
      const viewer = route === 'households' ? coMember : stranger;
      const open = await ROUTES[route](viewer, owner.user.id);
      expect(open).toEqual({ ids: [rowOf[route]], total: 1 });

      await setReach(owner, Reach.Private);

      expect(await ROUTES[route](viewer, owner.user.id)).toEqual(EMPTY);
      expect((await ROUTES[route](owner, owner.user.id)).ids).toContain(rowOf[route]);
    },
  );

  // Sharing a household doesn't open the profile. The household's own page is
  // where its members read each other's games.
  it("closes the collection to a co-member, who still sees the entry in the household's games", async () => {
    const { coMember, entryId, householdId, owner } = await arrange();
    expect((await ROUTES.collection(coMember, owner.user.id)).ids).toEqual([entryId]);

    await setReach(owner, Reach.Private);

    expect(await ROUTES.collection(coMember, owner.user.id)).toEqual(EMPTY);
    const pool = gamePoolEnvelope(
      await read(coMember, `/api/households/${householdId}/games`).expect(200),
      'GET /api/households/:id/games',
    );
    expect(pool.games.flatMap(({ owners }) => owners.map((row) => row.collectionEntryId))).toEqual([entryId]);
  });

  it.each(ROUTE_NAMES)('closes the %s to staff', async (route) => {
    const [{ owner, rowOf }, admin] = await Promise.all([arrange(), actors.admin()]);
    expect((await ROUTES[route](admin, owner.user.id)).ids).toContain(rowOf[route]);

    await setReach(owner, Reach.Private);

    expect(await ROUTES[route](admin, owner.user.id)).toEqual(EMPTY);
  });

  // The profile and by-id reads follow staff permissions; the four routes
  // follow the two people, until #1905 settles staff reads.
  it("still serves staff the profile in full, and its owner's entry by id", async () => {
    const [{ entryId, owner }, admin] = await Promise.all([arrange(), actors.admin()]);
    await setReach(owner, Reach.Private);

    const profile = userProfile(
      await read(admin, `/api/users/${owner.user.id}/profile`).expect(200),
      'GET /api/users/:id/profile as staff',
    );
    expect(profile['closed']).toBe(false);

    const entry = readCollectionEnvelope(
      await read(admin, `/api/game-collections/${entryId}`).expect(200),
      'GET /api/game-collections/:id as staff',
    );
    expect(entry.collection.id).toBe(entryId);
  });

  it('opens a Friends profile to a friend and not to a stranger', async () => {
    const { entryId, owner, stranger } = await arrange();
    const friend = await actors.user();
    await befriend(db.client, friend, owner);
    expect((await ROUTES.collection(stranger, owner.user.id)).ids).toEqual([entryId]);

    await setReach(owner, Reach.Friends);

    expect((await ROUTES.collection(friend, owner.user.id)).ids).toEqual([entryId]);
    expect(await ROUTES.collection(stranger, owner.user.id)).toEqual(EMPTY);
  });

  // Banned as user search reads it (#840), whatever the profile's reach.
  it.each(ROUTE_NAMES)('lists nothing of the %s of a banned user', async (route) => {
    const { coMember, owner, rowOf, stranger } = await arrange();
    const viewer = route === 'households' ? coMember : stranger;
    expect((await ROUTES[route](viewer, owner.user.id)).ids).toEqual([rowOf[route]]);

    await db.client.user.update({ where: { id: owner.user.id }, data: { banned: true } });

    expect(await ROUTES[route](viewer, owner.user.id)).toEqual(EMPTY);
  });

  // Neither holds a profile read, so asking their permissions whether the
  // profile is open would have closed every collection to them.
  it("lists a Public profile's Public entries for an anonymous user and for a key with collection key scopes alone", async () => {
    const [{ entryId, owner, stranger }, anonymous] = await Promise.all([arrange(), actors.anonymous()]);
    const key = await mintApiKey(baseUrl, db.client, stranger, {
      resourceType: ResourceType.GameCollection,
      slugs: ['read:game_collection:public'],
    });

    for (const caller of [anonymous, key]) {
      expect((await ROUTES.collection(caller, owner.user.id)).ids).toEqual([entryId]);
    }

    await setReach(owner, Reach.Private);

    for (const caller of [anonymous, key]) {
      expect(await ROUTES.collection(caller, owner.user.id)).toEqual(EMPTY);
    }
  });

  // Provisioning writes the profile after signup, detached from it. Until
  // then the user has closed nothing.
  it.each(ROUTE_NAMES)('keeps the %s of a user with no profile yet', async (route) => {
    const { coMember, owner, rowOf, stranger } = await arrange();
    const viewer = route === 'households' ? coMember : stranger;
    await db.client.userProfile.delete({ where: { userId: owner.user.id } });

    expect((await ROUTES[route](viewer, owner.user.id)).ids).toEqual([rowOf[route]]);
  });
});
