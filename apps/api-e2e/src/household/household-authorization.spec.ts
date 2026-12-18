import { FriendshipStatus, Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { arrangeFriendship, befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createMemberClient, membersPath } from './household-request';
import { createEnvelope, listEnvelope, readEnvelope } from './household-wire';

/**
 * The authorization half of #257: what CASL scoping actually admits and denies
 * against real rows, rather than what `accessibleBy` returns as a sentinel
 * object.
 *
 * Two things worth knowing before reading the 403 assertions, because the same
 * status arrives from two different layers:
 *
 *  - On READ, `PoliciesGuard` passes (every `SystemRole.User` holds
 *    `read:households`), the permission-scoped `findUnique` misses, and
 *    `householdExists` then disambiguates: 403 if the row is there, 404 if it
 *    is not.
 *  - On UPDATE and DELETE, a non-member never reaches the service at all.
 *    `update:household` / `delete:household` are carried only by the
 *    `HouseholdOwner` / `HouseholdAdmin` household roles (#160 pinned the role
 *    clause into the condition), so `ability.can(...)` is false and the guard
 *    throws first.
 *
 * Both are asserted. A single status arriving for two unrelated reasons is
 * exactly the arrangement where one path quietly stops holding.
 *
 * Neither applies to a household that is missing or soft-deleted. The liveness
 * guard runs before `PoliciesGuard` and answers 404 on every route that names
 * one, whatever the actor holds (#299).
 */
describe('household authorization', () => {
  const baseUrl = requireBaseUrl(process.env);
  const HOUSEHOLDS_PATH = '/api/households';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const listHouseholds = (actor: SessionActor) => request(baseUrl).get(HOUSEHOLDS_PATH).set(actor.headers);

  const readHousehold = (actor: SessionActor, id: string) =>
    request(baseUrl).get(`${HOUSEHOLDS_PATH}/${id}`).set(actor.headers);

  const renameHousehold = (actor: SessionActor, id: string, name: string) =>
    request(baseUrl).patch(`${HOUSEHOLDS_PATH}/${id}`).set(actor.headers).send({ name });

  const deleteHousehold = (actor: SessionActor, id: string) =>
    request(baseUrl).delete(`${HOUSEHOLDS_PATH}/${id}`).set(actor.headers);

  describe('reading a household', () => {
    it('admits a member and denies a non-member with 403, not 404', async () => {
      // Actors first, roster before any of them issues an authenticated
      // request: the ability cache populates lazily per user and the test
      // process cannot evict it (#256 ordering rule, #272).
      const owner = await actors.user();
      const member = await actors.user();
      const outsider = await actors.user();

      const fixture = await actors.householdWithMembers({
        owner,
        name: 'Readable household',
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });

      const asOwner = await readHousehold(owner, fixture.household.id).expect(200);
      expect(readEnvelope(asOwner, 'GET /api/households/:id as owner').household.id).toBe(fixture.household.id);

      await readHousehold(member, fixture.household.id).expect(200);

      // The disambiguation this issue exists to settle: the household is there,
      // the actor may not see it. 404 here would be defensible as
      // information-hiding, but it is not what the service does, and an
      // unasserted choice is one that changes by accident.
      await readHousehold(outsider, fixture.household.id).expect(403);
    });

    it('answers 404 for an id that does not exist', async () => {
      const actor = await actors.user();

      // `Household.id` has no wire-level format validation, so any string
      // reaches the scoped lookup — which is the path under test.
      await readHousehold(actor, `missing-${randomUUID()}`).expect(404);
    });

    // Survives #417 with its assertions intact, and is worth keeping for that
    // reason: these two actors are strangers, so the read returned the owner
    // their own household both before the route was scoped and after. What
    // moved is everything the union used to add on top — friends'
    // `Friends`-visible households, and every household on the server for
    // staff — which is asserted below.
    // The ladder reads upwards (#495). The friends rules once tested `Friends`
    // alone, so a household whose reach was widened past it hid from the
    // friends who read it before. `Public` grants nobody further yet: what a
    // stranger sees of a household is #231's, so no route sets it and the row
    // is arranged directly.
    it.each([Reach.Friends, Reach.FriendsOfFriends, Reach.Public])(
      "admits a member's friend to a %s household and its roster, and refuses a stranger",
      async (reach) => {
        const friend = await actors.user();
        const viewer = await actors.user();
        const stranger = await actors.user();

        const shared = await actors.householdWithMembers({ owner: friend, name: `Reaching ${reach}` });
        await db.client.household.update({ where: { id: shared.household.id }, data: { reach } });
        await befriend(db.client, viewer, friend);

        await readHousehold(viewer, shared.household.id).expect(200);
        const roster = await request(baseUrl).get(membersPath(shared.household.id)).set(viewer.headers).expect(200);
        expect((roster.body.members as { userId: string }[]).map((member) => member.userId)).toEqual([friend.user.id]);

        await readHousehold(stranger, shared.household.id).expect(403);
        await request(baseUrl).get(membersPath(shared.household.id)).set(stranger.headers).expect(403);
      },
    );

    it("refuses a member's friend a Private household and its roster", async () => {
      const friend = await actors.user();
      const viewer = await actors.user();

      const kept = await actors.householdWithMembers({ owner: friend, name: 'Members only' });
      await befriend(db.client, viewer, friend);

      // Private is the default, so this is every household no one widened.
      expect(kept.household.reach).toBe(Reach.Private);
      await readHousehold(viewer, kept.household.id).expect(403);
      await request(baseUrl).get(membersPath(kept.household.id)).set(viewer.headers).expect(403);
    });

    /**
     * Which friendships admit a member's friend (#294). Only an accepted one
     * does, in either direction. In each case an accepted friend of the same
     * member reads the same `Friends` household first, so the refusal is the
     * friendship's state and not the household.
     */
    describe('which friendships admit a friend (#294)', () => {
      const { leave } = createMemberClient(baseUrl);

      const arrangeFriendsHousehold = async () => {
        const [owner, viewer, acceptedFriend] = await Promise.all([actors.user(), actors.user(), actors.user()]);
        const shared = await actors.householdWithMembers({ owner, name: `Friends ${randomUUID().slice(0, 8)}` });
        await db.client.household.update({ where: { id: shared.household.id }, data: { reach: Reach.Friends } });
        await befriend(db.client, acceptedFriend, owner);

        return { owner, viewer, acceptedFriend, householdId: shared.household.id };
      };

      it.each([
        ['a pending request from the viewer', FriendshipStatus.Pending, 'viewer'],
        ['a pending request from the member', FriendshipStatus.Pending, 'member'],
        ['a block by the viewer', FriendshipStatus.Blocked, 'viewer'],
        ['a block by the member', FriendshipStatus.Blocked, 'member'],
      ] as const)('refuses %s', async (_case, status, requester) => {
        const { owner, viewer, acceptedFriend, householdId } = await arrangeFriendsHousehold();
        const [from, to] = requester === 'viewer' ? [viewer, owner] : [owner, viewer];
        await arrangeFriendship(db.client, from, to, status);

        await readHousehold(acceptedFriend, householdId).expect(200);
        await readHousehold(viewer, householdId).expect(403);
      });

      // `FriendsOfFriends` admits direct friends only until #231 decides what a
      // household opens beyond its members' friends (#496).
      it('refuses a friend of a friend, at FriendsOfFriends', async () => {
        const { viewer, acceptedFriend, householdId } = await arrangeFriendsHousehold();
        await db.client.household.update({ where: { id: householdId }, data: { reach: Reach.FriendsOfFriends } });
        await befriend(db.client, viewer, acceptedFriend);

        await readHousehold(acceptedFriend, householdId).expect(200);
        await readHousehold(viewer, householdId).expect(403);
      });

      it('refuses a friend of a member who has left', async () => {
        const [owner, member, viewer] = await Promise.all([actors.user(), actors.user(), actors.user()]);
        const shared = await actors.householdWithMembers({
          owner,
          name: `Left ${randomUUID().slice(0, 8)}`,
          members: [{ actor: member, role: SystemRole.HouseholdMember }],
        });
        const householdId = shared.household.id;
        await db.client.household.update({ where: { id: householdId }, data: { reach: Reach.Friends } });
        await befriend(db.client, viewer, member);

        // Control: while the member belongs, their friend reads the household.
        await readHousehold(viewer, householdId).expect(200);

        await leave(member, householdId).expect(200);
        await readHousehold(viewer, householdId).expect(403);
      });

      it('answers 404 to a friend once the household is deleted', async () => {
        const { owner, acceptedFriend, householdId } = await arrangeFriendsHousehold();

        await readHousehold(acceptedFriend, householdId).expect(200);
        await deleteHousehold(owner, householdId).expect(200);
        await readHousehold(acceptedFriend, householdId).expect(404);
      });
    });

    it('lists only the actor\u2019s own households, and a non-member sees absence', async () => {
      const owner = await actors.user();
      const outsider = await actors.user();

      const fixture = await actors.householdWithMembers({ owner, name: 'Not yours' });

      const ownList = listEnvelope(await listHouseholds(owner).expect(200), 'GET /api/households as owner');
      expect(ownList.households.map((household) => household.id)).toEqual([fixture.household.id]);
      // #230: `total` is scoped like the rows, so it counts the actor's page set
      // rather than every household on the server.
      expect(ownList.pagination).toMatchObject({ page: 1, total: 1, totalPages: 1, hasMore: false });

      // Absence, where the detail route would answer 403: a list has no
      // existence probe to disambiguate against, so a household outside the
      // caller's memberships is simply not in the page.
      const outsiderList = listEnvelope(await listHouseholds(outsider).expect(200), 'GET /api/households as outsider');
      expect(outsiderList.households).toEqual([]);
      expect(outsiderList.pagination).toMatchObject({ total: 0, totalPages: 0, hasMore: false });
    });
  });

  /**
   * #364, rewritten by #417 rather than retired. Until #417 this route widened
   * with the caller's role and friendships, and two of the tests below
   * asserted that widening as correct; #364's membership-only route was the
   * contrast. The route is first-person now — the caller's own memberships,
   * the same question for everybody — so what was the control has become the
   * invariant, and #420 removed the membership-only route as a duplicate.
   */
  describe('the first-person household list', () => {
    it('gives every caller only their own memberships, however elevated', async () => {
      // Every actor before any of them issues an authenticated request, then
      // the rosters (the ordering rule). Concurrent factory calls share one
      // in-flight Owner mint, so nobody else can land in the Owner seat.
      const [serverOwner, admin, moderator, plainUser, stranger] = await Promise.all([
        actors.owner(),
        actors.admin(),
        actors.moderator(),
        actors.user(),
        actors.user(),
      ]);

      const [ofAdmin, ofModerator, ofPlainUser, strangers] = await Promise.all([
        actors.householdWithMembers({ owner: admin, name: 'The admin lives here' }),
        actors.householdWithMembers({ owner: moderator, name: 'The moderator lives here' }),
        actors.householdWithMembers({ owner: plainUser, name: 'An ordinary household' }),
        // A fourth household none of them belongs to, so "only their own" is a
        // real exclusion rather than an artefact of there being nothing else.
        actors.householdWithMembers({ owner: stranger, name: 'Nothing to do with any of them' }),
      ]);

      // The control. Every list assertion below would pass unchanged for an
      // actor whose elevation never took effect, so it is proven here rather
      // than assumed: the detail route still reads on the ceiling alone, and a
      // stranger's household is exactly where a staff ceiling shows. Admin and
      // Moderator reach it through `read:public_content` — an unconditioned
      // `read` on `subject: 'all'`, which before #417 also handed each of them
      // all four households as a LIST — and the Owner through `manage:all`.
      await readHousehold(admin, strangers.household.id).expect(200);
      await readHousehold(moderator, strangers.household.id).expect(200);
      await readHousehold(serverOwner, strangers.household.id).expect(200);
      await readHousehold(plainUser, strangers.household.id).expect(403);

      const ownHouseholds = [
        ['an admin', admin, ofAdmin],
        ['a moderator', moderator, ofModerator],
        ['a plain user', plainUser, ofPlainUser],
      ] as const;

      for (const [who, actor, own] of ownHouseholds) {
        const page = listEnvelope(await listHouseholds(actor).expect(200), `GET /api/households as ${who}`);
        expect(page.households.map((household) => household.id)).toEqual([own.household.id]);
        expect(page.pagination).toMatchObject({ page: 1, total: 1, totalPages: 1, hasMore: false });
      }

      // The sharpest statement of the change, and why the Owner sentinel is
      // dragged into this test: it holds `manage:all`, belongs to no household,
      // and therefore now receives nothing at all. Four households exist.
      const ownerPage = listEnvelope(
        await listHouseholds(serverOwner).expect(200),
        'GET /api/households as the server Owner',
      );
      expect(ownerPage.households).toEqual([]);
      expect(ownerPage.pagination).toMatchObject({ total: 0, totalPages: 0, hasMore: false });
    });

    it("omits a friend's Friends-visible household from the list, while the detail route still admits it", async () => {
      // The case `pagination.total` cannot detect at all: before #417 this
      // household appeared in an ordinary user's list with no membership behind
      // it, so a client treating absence as removal would have been wrong about
      // a household it never belonged to. #364 excluded it from the
      // membership-only route it added; #417 excludes it here.
      const friend = await actors.user();
      const viewer = await actors.user();

      const shared = await actors.householdWithMembers({ owner: friend, name: 'Visible to friends' });
      await db.client.household.update({
        where: { id: shared.household.id },
        data: { reach: Reach.Friends },
      });
      await befriend(db.client, viewer, friend);

      const page = listEnvelope(await listHouseholds(viewer).expect(200), 'GET /api/households as a friend');
      expect(page.households).toEqual([]);
      expect(page.pagination).toMatchObject({ total: 0, totalPages: 0, hasMore: false });

      // #417: friend reach is NARROWED, not withdrawn, and this is the
      // assertion that makes deferring #485 safe rather than merely convenient.
      // `read:households:friends` still reaches the household through the
      // detail route — it has only lost its effect on a first-person LIST. A
      // 403 here would mean the grant had become dead weight and the
      // path-parameterized route were owed immediately, not eventually.
      await readHousehold(viewer, shared.household.id).expect(200);
    });

    it('omits a soft-deleted household from the list even though the caller\u2019s member row survives it', async () => {
      // #364. `deleteHousehold` retains member rows by design, so the
      // membership clause on its own still matches a dead household — the
      // member row is asserted precisely so this cannot be mistaken for a
      // fixture that tore itself down.
      const owner = await actors.user();
      const fixture = await actors.householdWithMembers({ owner, name: 'About to be deleted' });

      await deleteHousehold(owner, fixture.household.id).expect(200);

      const survivingMembership = await db.client.householdMember.findFirst({
        where: { householdId: fixture.household.id, userId: owner.user.id },
        select: { id: true },
      });
      expect(survivingMembership).not.toBeNull();

      const page = listEnvelope(
        await listHouseholds(owner).expect(200),
        'GET /api/households as its owner, after a soft delete',
      );
      expect(page.households).toEqual([]);
      expect(page.pagination).toMatchObject({ total: 0, totalPages: 0, hasMore: false });
    });
  });

  describe('updating a household', () => {
    it('lets an owner rename it', async () => {
      const owner = await actors.user();
      const fixture = await actors.householdWithMembers({ owner, name: 'Before' });

      const response = await renameHousehold(owner, fixture.household.id, 'After').expect(200);
      expect(createEnvelope(response, 'PATCH /api/households/:id').household.name).toBe('After');

      const persisted = await db.client.household.findUniqueOrThrow({ where: { id: fixture.household.id } });
      expect(persisted.name).toBe('After');
    });

    it('denies a plain member, whose household role carries no update grant', async () => {
      const owner = await actors.user();
      const member = await actors.user();

      const fixture = await actors.householdWithMembers({
        owner,
        name: 'Members cannot rename this',
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });

      await renameHousehold(member, fixture.household.id, 'Renamed by a member').expect(403);

      const persisted = await db.client.household.findUniqueOrThrow({ where: { id: fixture.household.id } });
      expect(persisted.name).toBe('Members cannot rename this');
    });

    it('denies a non-member with 403 rather than 404', async () => {
      const owner = await actors.user();
      const outsider = await actors.user();
      const fixture = await actors.householdWithMembers({ owner, name: 'Untouchable' });

      await renameHousehold(outsider, fixture.household.id, 'Renamed by an outsider').expect(403);
    });

    it('answers 404 for an id that does not exist, even to an actor holding no household role (#299)', async () => {
      // This was 403, and pinned as 403: `PoliciesGuard` denied on the ability
      // alone, so the existence probe was never reached. 404 won because the
      // 403 depended on unrelated state. An outsider who owns some OTHER
      // household holds an `update` rule, passes the guard, and got 404 for
      // the same request. The liveness guard now answers first for everyone.
      // It discloses nothing the read route did not already: `GET` answers
      // 404 here and 403 for a hidden live household.
      const outsider = await actors.user();

      await renameHousehold(outsider, `missing-${randomUUID()}`, 'Renamed').expect(404);
    });
  });

  describe('deleting a household', () => {
    it('is owner-only: a HouseholdAdmin is excluded along with plain members', async () => {
      // `delete:household` is one of the two slugs explicitly withheld from the
      // derived HouseholdAdmin list (the other being ownership transfer). The
      // Admin case is the one worth asserting: the list is derived by
      // subtraction, so a slug added to the owner list without being named in
      // `HOUSEHOLD_OWNER_ONLY` reaches Admin silently.
      const owner = await actors.user();
      const admin = await actors.user();
      const member = await actors.user();

      const fixture = await actors.householdWithMembers({
        owner,
        name: 'Owner-only delete',
        members: [
          { actor: admin, role: SystemRole.HouseholdAdmin },
          { actor: member, role: SystemRole.HouseholdMember },
        ],
      });

      await deleteHousehold(admin, fixture.household.id).expect(403);
      await deleteHousehold(member, fixture.household.id).expect(403);

      const stillThere = await db.client.household.findUniqueOrThrow({ where: { id: fixture.household.id } });
      expect(stillThere.deletedAt).toBeNull();

      await deleteHousehold(owner, fixture.household.id).expect(200);
    });

    it('lets a HouseholdAdmin rename what it may not delete', async () => {
      // The complement of the case above, and the reason the Admin denial is
      // about `delete` specifically rather than about Admins generally.
      const owner = await actors.user();
      const admin = await actors.user();

      const fixture = await actors.householdWithMembers({
        owner,
        name: 'Admin may rename',
        members: [{ actor: admin, role: SystemRole.HouseholdAdmin }],
      });

      await renameHousehold(admin, fixture.household.id, 'Renamed by an admin').expect(200);
    });
  });

  /**
   * The pair below is a matched control. Both make the same `PATCH` with the
   * same household role; the only difference is whether anything evicted the
   * actor's cached ability graph between the grant and the request. One asserts
   * that the server-side eviction works, the other that nothing else provides
   * it.
   */
  describe('the ability cache', () => {
    it('resolves a creator new HouseholdOwner grants on their next request', async () => {
      // #257. Note what this does NOT assert: a GET would return 200
      // whether or not eviction happened, because `read:households` lives on
      // the base User role with a `members.some.userId` condition that
      // `accessibleBy` renders into a Prisma WHERE evaluated against live rows.
      // Only a grant carried SOLELY by the HouseholdOwner household role makes
      // the cache observable, and `update:household` is that grant.
      const actor = await actors.user();

      // The POST is this actor's first authenticated request, so it populates
      // the graph cache with no household in it. `HouseholdService.create` then
      // calls `permissions.invalidateUser`.
      const created = createEnvelope(
        await request(baseUrl).post(HOUSEHOLDS_PATH).set(actor.headers).send({ name: 'Mine now' }).expect(201),
        'POST /api/households',
      );

      // Persisted ownership, as the issue asked: a real HouseholdMember row
      // carrying the HouseholdOwner role.
      const member = await db.client.householdMember.findFirstOrThrow({
        where: { householdId: created.household.id, userId: actor.user.id },
        select: { id: true },
      });
      const householdRole = await db.client.householdRole.findUniqueOrThrow({
        where: { householdMemberId: member.id },
        select: { role: { select: { name: true } } },
      });
      expect(householdRole.role.name).toBe(SystemRole.HouseholdOwner);

      // ...and the grants actually resolve. Without the eviction this is a 403
      // for the full 5-minute graph TTL.
      await renameHousehold(actor, created.household.id, 'Renamed by its creator').expect(200);
    });

    it('does not see a membership arranged after the actor first authenticated (#272)', async () => {
      // CHARACTERIZATION TEST. This pins a known limitation, not desired
      // behaviour: the ordering rule in `createHouseholdWithMembers` exists
      // because nothing evicts a graph the test process arranged around, and
      // #272 tracks whether that needs enforcing. When #272 is resolved this
      // assertion flips to 200 — do not "fix" it in the meantime by deleting
      // the test, which would remove the only signal that the rule is real.
      //
      // It also documents why the rule is dangerous rather than merely
      // inconvenient: on read paths a violation is invisible (live-row
      // conditions bypass the cache), and here it is a bare 403 that looks
      // exactly like a genuine denial.
      const actor = await actors.user();

      // First authenticated request: the graph is cached with no household.
      await listHouseholds(actor).expect(200);

      const fixture = await actors.householdWithMembers({ owner: actor, name: 'Arranged too late' });

      await renameHousehold(actor, fixture.household.id, 'Renamed with a stale graph').expect(403);

      // The rows are right; only the cache is stale. Asserted so a future
      // reader cannot mistake this for a fixture that failed to arrange.
      const householdRole = await db.client.householdRole.findUniqueOrThrow({
        where: { householdMemberId: fixture.owner.member.id },
        select: { role: { select: { name: true } } },
      });
      expect(householdRole.role.name).toBe(SystemRole.HouseholdOwner);
    });
  });
  /**
   * #1837. A household's roster is read under the `HouseholdMember` read
   * ceiling, apart from the household. The key reads its owner's household
   * through `read:households` and holds no read on members, so it gets the
   * household with an empty roster.
   */
  describe('the roster is read under its own ceiling (#1837)', () => {
    /** A list row's roster: the list's wire type doesn't carry it, since the staff list serves none (#419). */
    const rosterOf = (row: object | undefined): unknown => (row as { members?: unknown } | undefined)?.members;

    it('serves a key that may read households but not their members an empty roster, and the owner their own', async () => {
      const owner = await actors.user();
      const member = await actors.user();
      const fixture = await actors.householdWithMembers({
        owner,
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });
      const householdId = fixture.household.id;
      const key = await mintApiKey(baseUrl, db.client, owner, {
        slugs: ['read:households'],
        resourceType: ResourceType.Household,
      });

      const ownerDetail = readEnvelope(await readHousehold(owner, householdId).expect(200), 'GET /api/households/:id');
      expect(ownerDetail.household.members.map(({ userId }) => userId).sort()).toEqual(
        [owner.user.id, member.user.id].sort(),
      );

      const keyDetail = readEnvelope(
        await request(baseUrl).get(`${HOUSEHOLDS_PATH}/${householdId}`).set(key.headers).expect(200),
        'GET /api/households/:id as a key',
      );
      expect(keyDetail.household.id).toBe(householdId);
      expect(keyDetail.household.members).toEqual([]);

      const keyList = listEnvelope(
        await request(baseUrl).get(HOUSEHOLDS_PATH).set(key.headers).expect(200),
        'GET /api/households as a key',
      );
      expect(keyList.households.map(({ id }) => id)).toEqual([householdId]);
      expect(rosterOf(keyList.households[0])).toEqual([]);

      const ownerList = listEnvelope(await listHouseholds(owner).expect(200), 'GET /api/households');
      expect(rosterOf(ownerList.households.find(({ id }) => id === householdId))).toHaveLength(2);
    });
  });
});
