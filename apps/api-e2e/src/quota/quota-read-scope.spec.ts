import { InviteStatus, QuotaScope, ResourceType, SystemRole } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { arrangeInvite, createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { quotasEnvelope } from './quota-wire';

/**
 * Which quotas each list answers with, over the real routes (#515).
 *
 * `GET /api/quotas` used to take the actor's ceiling as its whole answer, so
 * one list mixed the server's quotas with every household the actor
 * administers. It now lists only the quotas that belong to no household:
 * server and user quotas and the default quotas. A household's own and
 * per-member quotas moved to `GET /api/households/:householdId/quotas`, which
 * its owners and admins, staff and the Owner may read. Both are paged, and the
 * server's list takes filters (#374).
 *
 * The rows are arranged directly: setting a quota is not what is under test,
 * and no route writes a server or user quota for a household admin to see.
 */
describe('quota read scope', () => {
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

  const listServerQuotas = (actor: SessionActor, query: Record<string, string | number> = {}) =>
    request(baseUrl).get('/api/quotas').query(query).set(actor.headers);

  const listHouseholdQuotas = (caller: Caller, householdId: string) =>
    request(baseUrl).get(`/api/households/${householdId}/quotas`).set(caller.headers);

  const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort();

  /**
   * A household with an owner and a plain member, a second household with an
   * admin of its own, and a quota of every kind: the server's, a user's, a
   * default, each household's own, and one per-member quota.
   */
  const arrange = async () => {
    const [admin, householdOwner, householdMember, otherOwner, otherAdmin, plainUser] = await Promise.all([
      actors.admin(),
      actors.user(),
      actors.user(),
      actors.user(),
      actors.user(),
      actors.user(),
    ]);

    const [{ household, members }, { household: otherHousehold }] = await Promise.all([
      actors.householdWithMembers({
        owner: householdOwner,
        members: [{ actor: householdMember, role: SystemRole.HouseholdMember }],
      }),
      actors.householdWithMembers({
        owner: otherOwner,
        members: [{ actor: otherAdmin, role: SystemRole.HouseholdAdmin }],
      }),
    ]);

    const quota = (scope: QuotaScope, scopeId: string, householdId: string | null, resource: string) =>
      db.client.quota.create({ data: { scope, scopeId, householdId, resource, limit: 8n }, select: { id: true } });

    const [server, user, memberDefault, own, perMember, others] = await Promise.all([
      quota(QuotaScope.Server, '*', null, 'storage_bytes'),
      quota(QuotaScope.User, plainUser.user.id, null, 'webhook_subscription_count'),
      quota(QuotaScope.HouseholdMember, '*', null, 'storage_bytes'),
      quota(QuotaScope.Household, household.id, household.id, 'household_member_count'),
      quota(QuotaScope.HouseholdMember, members[0].member.id, household.id, 'storage_bytes'),
      quota(QuotaScope.Household, otherHousehold.id, otherHousehold.id, 'household_member_count'),
    ]);

    return {
      actors: { admin, householdOwner, householdMember, otherAdmin, plainUser },
      household,
      rows: {
        unattached: idsOf([server, user, memberDefault]),
        user: user.id,
        storage: idsOf([server, memberDefault]),
        household: idsOf([own, perMember]),
        otherHousehold: others.id,
      },
    };
  };

  it("lists a household's owner its household's quotas on the household's route, and none on the server's", async () => {
    const { actors: who, household, rows } = await arrange();

    const { quotas: own } = quotasEnvelope(
      await listHouseholdQuotas(who.householdOwner, household.id).expect(200),
      'GET /api/households/:householdId/quotas as its owner',
    );
    expect(idsOf(own)).toEqual(rows.household);

    // Their only quota permission is on their household's rows, and none of
    // those belongs to no household.
    const server = quotasEnvelope(
      await listServerQuotas(who.householdOwner).expect(200),
      'GET /api/quotas as a household owner',
    );
    expect(server.quotas).toEqual([]);
    expect(server.pagination.total).toBe(0);
  });

  // The member holds no quota permission at all and is refused at the route's
  // type gate. The other household's admin passes that gate on their own
  // household's permission, so it is the instance check that refuses them.
  // Without it they would get an empty list where the member gets 403.
  it("refuses a plain member, and an admin of another household, the household's quotas", async () => {
    const { actors: who, household } = await arrange();

    await listHouseholdQuotas(who.householdMember, household.id).expect(403);
    await listHouseholdQuotas(who.otherAdmin, household.id).expect(403);
  });

  it("lists Admin a household's quotas on its route, and only the unattached quotas on the server's", async () => {
    const { actors: who, household, rows } = await arrange();

    // The control: Admin reads the server list where the base role is
    // refused it, so the rows below come from Admin's `read:quota` and not
    // from the list being open to everyone.
    await listServerQuotas(who.plainUser).expect(403);

    const { quotas: server } = quotasEnvelope(
      await listServerQuotas(who.admin).expect(200),
      'GET /api/quotas as Admin',
    );
    expect(idsOf(server)).toEqual(rows.unattached);

    // Admin's ceiling admits every quota, the other household's included, so
    // the household's route is what narrows it to the one household.
    const { quotas: own } = quotasEnvelope(
      await listHouseholdQuotas(who.admin, household.id).expect(200),
      'GET /api/households/:householdId/quotas as Admin',
    );
    expect(idsOf(own)).toEqual(rows.household);
    expect(idsOf(own)).not.toContain(rows.otherHousehold);
  });

  // The route's liveness guard answers only an actor every one of whose
  // abilities reads households, which a key scoped to quotas alone is not, and
  // a soft delete leaves the household's quota rows in place. So the service
  // checks liveness itself, after the instance check, as the invite list does.
  it("answers 404 to a key scoped to quotas alone, for a deleted household's quotas", async () => {
    const { actors: who, household, rows } = await arrange();
    const key = await mintApiKey(baseUrl, db.client, who.admin, {
      slugs: ['read:quota'],
      resourceType: ResourceType.Quota,
    });

    // The control: the key reads the household's quotas while it is live.
    const { quotas: live } = quotasEnvelope(
      await listHouseholdQuotas(key, household.id).expect(200),
      'GET /api/households/:householdId/quotas with a quota-scoped key',
    );
    expect(idsOf(live)).toEqual(rows.household);

    await db.client.household.update({ where: { id: household.id }, data: { deletedAt: new Date() } });

    await listHouseholdQuotas(key, household.id).expect(404);
  });

  describe('paging and filters (#374)', () => {
    it('pages the server list, reaching every quota once', async () => {
      const { actors: who, rows } = await arrange();

      const first = quotasEnvelope(
        await listServerQuotas(who.admin, { limit: 2 }).expect(200),
        'GET /api/quotas?limit=2 as Admin',
      );
      const second = quotasEnvelope(
        await listServerQuotas(who.admin, { limit: 2, page: 2 }).expect(200),
        'GET /api/quotas?limit=2&page=2 as Admin',
      );

      expect(first.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
      expect(second.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
      expect(idsOf([...first.quotas, ...second.quotas])).toEqual(rows.unattached);

      const past = quotasEnvelope(
        await listServerQuotas(who.admin, { limit: 2, page: 3 }).expect(200),
        'GET /api/quotas?limit=2&page=3 as Admin, past the final page',
      );
      expect(past.quotas).toEqual([]);
      expect(past.pagination).toEqual({ page: 3, limit: 2, total: 3, totalPages: 2, hasMore: false });
    });

    it("pages a household's list", async () => {
      const { actors: who, household, rows } = await arrange();
      const page = async (number: number) =>
        quotasEnvelope(
          await listHouseholdQuotas(who.householdOwner, household.id).query({ limit: 1, page: number }).expect(200),
          `GET /api/households/:householdId/quotas?limit=1&page=${number} as its owner`,
        );

      const [first, second] = [await page(1), await page(2)];

      expect(first.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2, hasMore: true });
      expect(second.pagination.hasMore).toBe(false);
      expect(idsOf([...first.quotas, ...second.quotas])).toEqual(rows.household);
    });

    it('filters the server list by scope and by resource, and counts only what matches', async () => {
      const { actors: who, rows } = await arrange();
      const filtered = async (query: Record<string, string>) => {
        const { quotas, pagination } = quotasEnvelope(
          await listServerQuotas(who.admin, query).expect(200),
          `GET /api/quotas?${new URLSearchParams(query)} as Admin`,
        );
        expect(pagination.total).toBe(quotas.length);

        return idsOf(quotas);
      };

      await expect(filtered({ scope: QuotaScope.User })).resolves.toEqual([rows.user]);
      await expect(filtered({ resource: 'storage_bytes' })).resolves.toEqual(rows.storage);
      // Each filter alone matches something here, so an empty answer means
      // both were applied.
      await expect(filtered({ scope: QuotaScope.User, resource: 'storage_bytes' })).resolves.toEqual([]);
    });

    // Each refusal is read, not only its status: a 400 alone would not say
    // which parameter was refused, or that the message was translated.
    it.each([
      ['an unknown scope', { scope: 'Nope' }, /^scope must be one of the following values: .*HouseholdMember/],
      ['an unknown resource', { resource: 'nope' }, /^resource must be one of the following values: .*storage_bytes/],
      ['a limit below 1', { limit: 0 }, /^limit must be a positive number$/],
      ['a page below 1', { page: 0 }, /^page must not be less than 1$/],
    ])('refuses %s on the server list, naming it', async (_name, query, message) => {
      const refused = await listServerQuotas(await actors.admin(), query);

      expectErrorEnvelope(refused, { status: 400, code: null });
      expect(refused.body.message).toEqual([expect.stringMatching(message)]);
    });

    it("refuses a filter on a household's list, which takes none", async () => {
      const { actors: who, household } = await arrange();

      const refused = await listHouseholdQuotas(who.householdOwner, household.id).query({
        scope: QuotaScope.Household,
      });

      expectErrorEnvelope(refused, { status: 400, code: null });
      expect(refused.body.message).toEqual([expect.stringMatching(/\bscope\b/)]);
    });
  });

  /**
   * #1916. A default limits every household with no quota of its own on that
   * resource. Its row belongs to no household, so the household's list used to
   * leave it out, and an owner learned of the limit when an invite was refused.
   */
  describe('the default that limits a household', () => {
    const RESOURCE = 'household_member_count';

    /** A household of one, and a default member limit of `limit` set by an admin who left a note. */
    const underDefault = async (limit: bigint) => {
      const [admin, owner, invitee] = await Promise.all([actors.admin(), actors.user(), actors.user()]);
      const { household } = await actors.householdWithMembers({ owner });
      const { id: defaultId } = await db.client.quota.create({
        data: {
          scope: QuotaScope.Household,
          scopeId: '*',
          resource: RESOURCE,
          limit,
          description: 'a note for staff',
          createdById: admin.user.id,
          updatedById: admin.user.id,
        },
      });

      return { admin, owner, invitee, household, defaultId };
    };

    const ownQuota = (householdId: string, limit: bigint, enforced = true) =>
      db.client.quota.create({
        data: { scope: QuotaScope.Household, scopeId: householdId, householdId, resource: RESOURCE, limit, enforced },
      });

    const householdQuotas = async (actor: SessionActor, householdId: string) =>
      quotasEnvelope(
        await listHouseholdQuotas(actor, householdId).expect(200),
        'GET /api/households/:householdId/quotas',
      );

    /** Accepts an invite to the household, which takes a second place in it. */
    const join = async (owner: SessionActor, invitee: SessionActor, householdId: string) => {
      const invite = await arrangeInvite(db.client, {
        inviter: owner,
        householdId,
        inviteeId: invitee.user.id,
        status: InviteStatus.Pending,
      });

      return request(baseUrl).post(`/api/invites/${invite.id}/accept`).set(invitee.headers);
    };

    it('is listed for the owner, who is refused by the limit it names', async () => {
      const { owner, invitee, household, defaultId } = await underDefault(1n);

      const { quotas, pagination } = await householdQuotas(owner, household.id);

      expect(pagination.total).toBe(1);
      expect(quotas).toEqual([
        expect.objectContaining({ id: defaultId, resource: RESOURCE, scopeId: null, enforced: true, limit: '1' }),
      ]);

      const refused = await join(owner, invitee, household.id);
      expect(refused.status).toBe(402);
      expect(refused.body).toMatchObject({ resource: RESOURCE, limit: quotas[0].limit });
    });

    // The note and the authors are staff's, and staff read them on the
    // server's list. The answer is the same whoever asks, so it is asked twice.
    it('carries no note and no authors, for the owner or for Admin, and opens no other default to the owner', async () => {
      const { admin, owner, household, defaultId } = await underDefault(5n);
      const withheld = { id: defaultId, description: null, createdById: null, updatedById: null };

      expect((await householdQuotas(owner, household.id)).quotas).toEqual([expect.objectContaining(withheld)]);
      expect((await householdQuotas(admin, household.id)).quotas).toEqual([expect.objectContaining(withheld)]);

      const server = quotasEnvelope(await listServerQuotas(admin).expect(200), 'GET /api/quotas as Admin');
      expect(server.quotas).toEqual([
        expect.objectContaining({ id: defaultId, description: 'a note for staff', createdById: admin.user.id }),
      ]);

      const owners = quotasEnvelope(await listServerQuotas(owner).expect(200), 'GET /api/quotas as the owner');
      expect(owners).toMatchObject({ quotas: [], pagination: { total: 0 } });
    });

    it("gives way to the household's own quota", async () => {
      const { owner, invitee, household } = await underDefault(1n);
      const own = await ownQuota(household.id, 2n);

      const { quotas, pagination } = await householdQuotas(owner, household.id);

      expect(pagination.total).toBe(1);
      expect(quotas).toEqual([expect.objectContaining({ id: own.id, scopeId: household.id, limit: '2' })]);
      expect((await join(owner, invitee, household.id)).status).toBeLessThan(300);
    });

    // The unit tests see only the arguments of the read. Here the page and the
    // total come from Postgres, over the household's rows and the defaults at once.
    it("is paged with the household's own quotas, and one that gives way is not counted", async () => {
      const { owner, household } = await underDefault(1n);
      const own = await ownQuota(household.id, 2n);
      const invites = await db.client.quota.create({
        data: { scope: QuotaScope.Household, scopeId: '*', resource: 'household_invite_daily_count', limit: 5n },
      });
      const page = async (number: number) =>
        quotasEnvelope(
          await listHouseholdQuotas(owner, household.id).query({ limit: 1, page: number }).expect(200),
          `GET /api/households/:householdId/quotas?limit=1&page=${number}`,
        );

      const [first, second] = [await page(1), await page(2)];

      expect(first.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2, hasMore: true });
      expect(second.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2, hasMore: false });
      expect([...first.quotas, ...second.quotas].map(({ id }) => id)).toEqual([invites.id, own.id]);
    });

    it("stays hidden by the household's own quota when that is switched off, which means no limit", async () => {
      const { owner, invitee, household } = await underDefault(1n);
      const own = await ownQuota(household.id, 1n, false);

      const { quotas } = await householdQuotas(owner, household.id);

      expect(quotas).toEqual([expect.objectContaining({ id: own.id, enforced: false })]);
      expect((await join(owner, invitee, household.id)).status).toBeLessThan(300);
    });
  });
});
