import { QuotaScope, ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectBackendsQueuedBehind, withBarrier } from '../support/lock-barrier';
import { quotaLockStatement } from '../support/quota-lock';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createMemberClient } from './household-request';
import { createEnvelope } from './household-wire';

const RESOURCE = 'household_count';
const HOUSEHOLDS_PATH = '/api/households';

/**
 * How many households a user may create (#1931): a quota resource counting, at
 * `User` scope, the households they created that aren't deleted. Past a hard
 * quota a create answers 402, and so does the founder's own restore of a
 * deleted household. No row means no quota.
 *
 * Each test gives its own user a quota of their own. A default quota would
 * limit every other suite's households as well.
 */
describe('household quota (#1931)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { transferOwnership } = createMemberClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const post = (actor: AuthenticatedActor, body: Record<string, unknown> = {}) =>
    request(baseUrl)
      .post(HOUSEHOLDS_PATH)
      .set(actor.headers)
      .send({ name: 'Game night', ...body });

  const createHousehold = async (actor: AuthenticatedActor): Promise<string> =>
    createEnvelope(await post(actor).expect(201), `POST ${HOUSEHOLDS_PATH}`).household.id;

  const remove = (actor: AuthenticatedActor, id: string) =>
    request(baseUrl).delete(`${HOUSEHOLDS_PATH}/${id}`).set(actor.headers);

  const restore = (actor: AuthenticatedActor, id: string) =>
    request(baseUrl).post(`${HOUSEHOLDS_PATH}/${id}/restore`).set(actor.headers);

  /** A quota of `limit` households for one user, a hard one unless told. */
  const setQuota = (userId: string, limit: number, { softOverage = false }: { softOverage?: boolean } = {}) =>
    db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: userId, resource: RESOURCE, limit: BigInt(limit), softOverage },
    });

  /** The households `actor` created that aren't deleted, which is what the quota counts. */
  const liveOf = (actor: SessionActor) =>
    db.client.household.count({ where: { createdById: actor.user.id, deletedAt: null } });

  const isDeleted = async (id: string) =>
    (await db.client.household.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } })).deletedAt !== null;

  const restoreWindows = (householdId: string) =>
    db.client.userPermission.count({ where: { resourceType: ResourceType.Household, resourceId: householdId } });

  it('refuses a create past the limit with 402, naming the quota, and makes no household', async () => {
    const founder = await actors.user();
    await setQuota(founder.user.id, 1);
    await createHousehold(founder);

    const refused = await post(founder).expect(402);

    expect(refused.body).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      message: 'The limit on households has been reached.',
      resource: RESOURCE,
      scope: QuotaScope.User,
      limit: '1',
      currentUsage: '1',
      attemptedAmount: '1',
    });
    expect(await db.client.household.count({ where: { createdById: founder.user.id } })).toBe(1);
  });

  it('frees a place when a household is deleted', async () => {
    const founder = await actors.user();
    await setQuota(founder.user.id, 1);
    const first = await createHousehold(founder);
    // Full before the delete, so the 201 after it is the place the delete freed.
    await post(founder).expect(402);

    await remove(founder, first).expect(200);

    await createHousehold(founder);
  });

  it("changes nobody's count when ownership is transferred", async () => {
    const [founder, heir] = await Promise.all([actors.user(), actors.user()]);
    const { household, members } = await actors.householdWithMembers({
      owner: founder,
      members: [{ actor: heir, role: SystemRole.HouseholdMember }],
    });
    await Promise.all([setQuota(founder.user.id, 1), setQuota(heir.user.id, 1)]);

    await transferOwnership(founder, household.id, members[0].member.id).expect(200);

    await post(founder).expect(402);
    await createHousehold(heir);
  });

  describe('a restore', () => {
    /** A household `founder` made and deleted, with their one place taken by another since. */
    const deletedAtTheLimit = async (coOwners: SessionActor[] = []) => {
      const founder = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner: founder,
        members: coOwners.map((actor) => ({ actor, role: SystemRole.HouseholdOwner })),
      });
      await setQuota(founder.user.id, 1);
      await remove(founder, household.id).expect(200);
      await createHousehold(founder);

      return { founder, householdId: household.id };
    };

    it("refuses the founder's at the limit with 402, and the household stays deleted with its restore window", async () => {
      const { founder, householdId } = await deletedAtTheLimit();

      const refused = await restore(founder, householdId).expect(402);

      expect(refused.body).toMatchObject({ code: 'QUOTA_EXCEEDED', resource: RESOURCE, limit: '1', currentUsage: '1' });
      expect(await isDeleted(householdId)).toBe(true);
      expect(await restoreWindows(householdId)).toBe(1);

      // The window still works once there is room.
      const other = await db.client.household.findFirstOrThrow({
        where: { createdById: founder.user.id, deletedAt: null },
        select: { id: true },
      });
      await remove(founder, other.id).expect(200);
      await restore(founder, householdId).expect(200);
      expect(await isDeleted(householdId)).toBe(false);
    });

    it("lets another owner's through, and leaves the founder over their limit", async () => {
      const coOwner = await actors.user();
      const { founder, householdId } = await deletedAtTheLimit([coOwner]);
      // Full too, so nothing is taken from the one restoring either.
      await setQuota(coOwner.user.id, 0);

      await restore(coOwner, householdId).expect(200);

      expect(await isDeleted(householdId)).toBe(false);
      expect(await liveOf(founder)).toBe(2);
      const refused = await post(founder).expect(402);
      expect(refused.body).toMatchObject({ limit: '1', currentUsage: '2' });
    });

    it("lets staff's through, and leaves the founder over their limit", async () => {
      const admin = await actors.admin();
      const { founder, householdId } = await deletedAtTheLimit();

      await restore(admin, householdId).expect(200);

      expect(await isDeleted(householdId)).toBe(false);
      expect(await liveOf(founder)).toBe(2);
    });

    // The answer for anyone who may not restore it, whatever their quota: 402
    // would tell them the household is there to restore.
    it('answers 404, not 402, to a founder at their limit whose restore window has passed', async () => {
      const founder = await actors.user();
      const { household } = await actors.householdWithMembers({ owner: founder });
      await setQuota(founder.user.id, 0);
      await remove(founder, household.id).expect(200);
      // Aged in place before the founder's next request, which reads their
      // permissions again (`household-restore.spec.ts`).
      await db.client.userPermission.updateMany({
        where: { resourceType: ResourceType.Household, resourceId: household.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });

      await restore(founder, household.id).expect(404);

      expect(await isDeleted(household.id)).toBe(true);
    });
  });

  /**
   * Two creates in flight for the one place left. The barrier holds the
   * founder's user row, which the household insert's foreign key waits for: the
   * first create stops there, past the quota, and the second stops behind it
   * at the quota's lock. Unlocked, both would have measured the place as free
   * and stopped at the insert.
   */
  describe('two creates for one place', () => {
    const raceForOnePlace = async (bodies: readonly [Record<string, unknown>, Record<string, unknown>]) => {
      const founder = await actors.user();
      await setQuota(founder.user.id, 1);

      const responses = await withBarrier(async (barrier) => {
        const { holder } = barrier;

        await holder.begin();
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [founder.user.id]);

        // supertest sends nothing until asked, so `then` sends both now.
        const inFlight = bodies.map((body) => post(founder, body).then((response) => response));

        const queued = await expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: 'one create at the household insert, and the other at the quota lock behind it',
        });

        await holder.commit();

        return { queries: queued.map(({ query }) => query), settled: await Promise.all(inFlight) };
      });

      return { founder, ...responses };
    };

    it('makes one household and refuses the other create', async () => {
      const { founder, queries, settled } = await raceForOnePlace([{ name: 'One' }, { name: 'Other' }]);

      expect(queries).toContain(quotaLockStatement.text);
      expect(settled.map(({ status }) => status).sort()).toEqual([201, 402]);
      expect(await liveOf(founder)).toBe(1);
    });

    // Both requests are one create, sent twice. The one refused lost its place
    // to its own duplicate, so it answers with that one's household.
    it('answers both with the one household when they carry one client request id', async () => {
      const body = { name: 'Sent twice', clientRequestId: `e2e-key-${randomUUID()}` };

      const { founder, settled } = await raceForOnePlace([body, body]);

      expect(settled.map(({ status }) => status)).toEqual([201, 201]);
      const [first, second] = settled.map(
        (response) => createEnvelope(response, `POST ${HOUSEHOLDS_PATH} (twice at once)`).household.id,
      );
      expect(second).toBe(first);
      expect(await liveOf(founder)).toBe(1);
    });
  });

  it('lets a household past a soft quota through, new or restored', async () => {
    const founder = await actors.user();
    const { household } = await actors.householdWithMembers({ owner: founder });
    await remove(founder, household.id).expect(200);
    await setQuota(founder.user.id, 0, { softOverage: true });

    await restore(founder, household.id).expect(200);
    await createHousehold(founder);

    expect(await liveOf(founder)).toBe(2);
  });

  it('limits nobody without a quota', async () => {
    const founder = await actors.user();

    for (let made = 0; made < 3; made++) {
      await createHousehold(founder);
    }

    expect(await liveOf(founder)).toBe(3);
  });
});
