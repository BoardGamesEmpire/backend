import { Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { ListHouseholdsEnvelope } from './household-wire';
import { listEnvelope } from './household-wire';

/**
 * `GET /api/users/:id/households` over the real route (#485): another user's
 * households, the ones the actor may read.
 *
 * The scope is the target's memberships, and the actor's ceiling clips it.
 * A user path never refuses: a stranger, or an id that names no one, gets an
 * empty page, as on `users/:userId/game-collections` (#514).
 *
 * Every household here is the test's own, so the assertions pin whole pages.
 * Actors, households and friendships are arranged before any of them makes an
 * authenticated request: the ability cache fills on a user's first request
 * and the test process can't evict it (#256).
 */
describe("another user's households (#485)", () => {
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

  /** A session or an API key: whatever the request authenticates with. */
  type HeaderBearer = { readonly headers: Readonly<Record<string, string>> };

  const list = (actor: HeaderBearer, userId: string) =>
    request(baseUrl).get(`/api/users/${userId}/households`).query({ limit: 100 }).set(actor.headers);

  const page = async (actor: HeaderBearer, userId: string): Promise<ListHouseholdsEnvelope> =>
    listEnvelope(await list(actor, userId).expect(200), 'GET /api/users/:id/households');

  const idsOf = ({ households }: ListHouseholdsEnvelope) => households.map(({ id }) => id).sort();

  /**
   * The target T owns a `Friends` household and a `Private` one, in which M
   * is a member. F is T's accepted friend, S a stranger to everyone.
   */
  const arrange = async () => {
    const [target, friend, stranger, member] = await Promise.all([
      actors.user(),
      actors.user(),
      actors.user(),
      actors.user(),
    ]);

    const open = await actors.householdWithMembers({ owner: target });
    await db.client.household.update({ where: { id: open.household.id }, data: { reach: Reach.Friends } });
    const kept = await actors.householdWithMembers({
      owner: target,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });
    await befriend(db.client, friend, target);

    return { target, friend, stranger, member, openId: open.household.id, keptId: kept.household.id };
  };

  it("lists a friend the target's Friends household, with the roster a friend may read", async () => {
    const { target, friend, openId } = await arrange();

    const asFriend = await page(friend, target.user.id);

    expect(idsOf(asFriend)).toEqual([openId]);
    expect(asFriend.pagination.total).toBe(1);
    const roster = (asFriend.households[0] as unknown as { members: { userId: string }[] }).members;
    expect(roster.map(({ userId }) => userId)).toEqual([target.user.id]);
  });

  // A user path never refuses: the type-level check passes every user, and
  // the ceiling leaves a stranger nothing (#514).
  it('answers a stranger an empty 200', async () => {
    const { target, stranger } = await arrange();

    const asStranger = await page(stranger, target.user.id);

    expect(asStranger.households).toEqual([]);
    expect(asStranger.pagination.total).toBe(0);
  });

  it('lists a co-member the Private household they share with the target', async () => {
    const { target, member, keptId } = await arrange();

    expect(idsOf(await page(member, target.user.id))).toEqual([keptId]);
  });

  // Membership is the roster read backwards, so it takes the member read
  // ceiling too (#1837): a key that may read households but not their members
  // would otherwise rebuild a roster one user at a time.
  it('lists nothing to a key that may read households but not their members, though its owner shares one with the target', async () => {
    const { target, member, keptId } = await arrange();
    const key = await mintApiKey(baseUrl, db.client, member, {
      slugs: ['read:households'],
      resourceType: ResourceType.Household,
    });

    // The control: the key reads the household itself.
    await request(baseUrl).get(`/api/households/${keptId}`).set(key.headers).expect(200);

    const asKey = await page(key, target.user.id);

    expect(asKey.households).toEqual([]);
    expect(asKey.pagination.total).toBe(0);
  });

  it('lists the target their own households, Private ones included', async () => {
    const { target, openId, keptId } = await arrange();

    expect(idsOf(await page(target, target.user.id))).toEqual([keptId, openId].sort());
  });

  it('drops a household once it is deleted', async () => {
    const { target, friend, openId } = await arrange();
    await request(baseUrl).delete(`/api/households/${openId}`).set(target.headers).expect(200);

    expect((await page(friend, target.user.id)).households).toEqual([]);
  });

  // An id that names no one reads as a user who shows the actor nothing, so
  // the route says nothing about whether a user exists.
  it('answers an empty 200 for an id that names no user', async () => {
    const { friend } = await arrange();

    const unknown = await page(friend, randomUUID());

    expect(unknown.households).toEqual([]);
    expect(unknown.pagination.total).toBe(0);
  });
});
