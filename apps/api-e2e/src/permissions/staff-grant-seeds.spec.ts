import { Action, parseTemplate, ResourceType, RiskLevel, SystemRole } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { createMemberClient, membersPath } from '../household/household-request';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * What #244 changed, asserted against the SEEDED rows rather than the catalog
 * the unit specs read, and then against the running server rather than either.
 * `libs/database/src/lib/catalog/known-catalog-defects.spec.ts` proves the
 * shipped catalog holds no inert staff edge, and `ability.factory.spec.ts`
 * proves the composed Admin role reaches a household it is no member of.
 * Neither sees the reconciler: the first suite below is that join, and a seed
 * that wrote something other than what the catalog declares fails here instead
 * of surfacing as a 403 — or, worse, as an unfiltered query — inside another
 * suite.
 *
 * None of that sees the SERVICES, which is the gap the second suite closes and
 * the reason it exists. A grant can be declared, seeded, and composed into the
 * ability correctly and still authorize nothing, because the route behind it
 * refuses the actor on grounds CASL never sees.
 * `update:household_role:transfer-ownership:administer` shipped exactly that
 * way: `transferOwnership` requires the actor to be an owning MEMBER of the
 * household, so the "transfer ownership of any household as server staff"
 * floor never existed. Three specs asserted it was real; all three were reading
 * the catalog. Every floor slug with a route now has one test that drives it.
 *
 * The `permissions`/`roles`/`role_permissions` tables are on the e2e sweep's
 * preserved list, so these are the same rows every other suite runs against.
 * Actors are NOT preserved — the sweep truncates before every test — so the
 * behavioral suite arranges its own inside each test rather than in `beforeAll`.
 */
describe('staff grant seeds', () => {
  // Unused directly, but requiring it keeps this suite runnable only inside
  // the e2e harness (seeded DB), matching every sibling suite's contract.
  requireBaseUrl(process.env);

  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const permission = (slug: string) => db.client.permission.findUniqueOrThrow({ where: { slug } });

  const roleSlugs = async (roleName: SystemRole): Promise<string[]> => {
    const role = await db.client.role.findUniqueOrThrow({
      where: { name: roleName },
      select: { permissions: { select: { permission: { select: { slug: true } } } } },
    });

    return role.permissions.map((row) => row.permission.slug);
  };

  it('leaves no live staff wildcard, and no grant of it', async () => {
    // It was an unconditioned `manage` on 'all', which made Admin and Moderator
    // each functionally Owner. "Retired" is literal (#235): the reconciler
    // tombstones a System row the manifest stops listing by setting `retiredAt`,
    // and separately hard-deletes the grant edges. This harness seeds a fresh
    // container, so here the row is simply absent — but an already-seeded
    // database keeps the tombstone, and asserting absence would fail there on an
    // upgrade that is not a regression. What holds in both is that nothing LIVE
    // remains, which is the property authorization reads: every role → permission
    // hop in `permissions.service.ts` filters `retiredAt: null`.
    await expect(
      db.client.permission.count({ where: { slug: 'manage:content:moderate', retiredAt: null } }),
    ).resolves.toBe(0);

    for (const roleName of [SystemRole.Admin, SystemRole.Moderator]) {
      await expect(roleSlugs(roleName)).resolves.not.toContain('manage:content:moderate');
    }
  });

  it('leaves `manage` on the wildcard subject to Owner alone', async () => {
    // Live rows only, for the same reason: a tombstoned wildcard still carries
    // `subject: 'all'` and would show up here on an upgraded database.
    const wildcards = await db.client.permission.findMany({
      where: { subject: 'all', retiredAt: null },
      select: { slug: true, action: true },
    });

    expect(wildcards.map(({ slug }) => slug).sort()).toEqual(['manage:all', 'read:public_content']);

    const admin = await roleSlugs(SystemRole.Admin);
    const moderator = await roleSlugs(SystemRole.Moderator);

    expect(admin).not.toContain('manage:all');
    expect(moderator).not.toContain('manage:all');
    // The surviving wildcard is read-only, and staff keep it: cross-subject
    // read is the substance of a triage role, and it is why no read variant
    // is seeded below.
    expect(admin).toContain('read:public_content');
    expect(moderator).toContain('read:public_content');
  });

  it('seeds the staff floor unconditioned, because no scope variable can reach a foreign household', async () => {
    // A global role arrives through the `roles` pass, which supplies neither
    // `householdId` nor `eventId`. A condition naming either would render to
    // `''` and match no row, so empty `conditions` is not laxity here — it is
    // the only rendering that authorizes anything at all. Restore is the one
    // floor slug with a condition, a static one, and is pinned on its own
    // below.
    const floor = [
      ['manage:household_member:administer', Action.manage, ResourceType.HouseholdMember],
      ['delete:household:administer', Action.delete, ResourceType.Household],
      ['delete:play:moderate', Action.delete, ResourceType.Play],
      ['delete:play_log_entry:moderate', Action.delete, ResourceType.PlayLogEntry],
      ['delete:play_note:moderate', Action.delete, ResourceType.PlayNote],
    ] as const;

    for (const [slug, action, subject] of floor) {
      const row = await permission(slug);

      // `toEqual` on a projection, NOT `toMatchObject` on the row.
      // `toMatchObject` matches recursively, so `{ conditions: {} }` is
      // satisfied by ANY object — including a fully templated blob. Adding a
      // condition to one of these would leave the assertion green while every
      // staff write silently became inert, which is the precise failure this
      // test names in its title.
      expect({
        action: row.action,
        subject: row.subject,
        conditions: row.conditions,
        riskLevel: row.riskLevel,
      }).toEqual({ action, subject, conditions: {}, riskLevel: RiskLevel.Critical });
    }
  });

  it('reaches Admin with the whole floor, and Moderator with the moderation half only', async () => {
    const admin = await roleSlugs(SystemRole.Admin);
    const moderator = await roleSlugs(SystemRole.Moderator);

    expect(admin).toEqual(
      expect.arrayContaining([
        'manage:household_member:administer',
        'delete:household:administer',
        'delete:play:moderate',
        'delete:play_log_entry:moderate',
        'delete:play_note:moderate',
      ]),
    );

    expect(moderator).toContain('delete:play:moderate');
    // Staff can delete a play and not edit one, so removing an entry from its
    // log is a permission of its own (#2010).
    expect(moderator).toContain('delete:play_log_entry:moderate');
    expect(moderator).toContain('delete:play_note:moderate');
    // Moderation is not administration: removing content is not deleting a
    // household or rewriting its roster.
    expect(moderator).not.toContain('manage:household_member:administer');
    expect(moderator).not.toContain('delete:household:administer');
  });

  it('holds no grant Admin cannot render, which is what enumerating the list bought', async () => {
    // The 77 dropped edges were all templated on `{{ householdId }}` or
    // `{{ eventId }}`. Asserting the property rather than the list: any new
    // household- or event-templated slug reaching Admin fails here, whatever
    // it is called.
    //
    // PARSED, not string-matched. `{{householdId}}`, `{{  householdId }}` and
    // the section form `{{#householdId}}` all render identically and none of
    // them contains the literal `{{ householdId }}`, so a substring test
    // reports a clean list for exactly the templates it exists to catch. This
    // is the same `parseTemplate` the unit guard uses, so the two cannot drift
    // on what counts as a variable.
    const role = await db.client.role.findUniqueOrThrow({
      where: { name: SystemRole.Admin },
      select: { permissions: { select: { permission: { select: { slug: true, conditions: true } } } } },
    });

    const unrenderable = role.permissions
      .map(({ permission: { slug, conditions } }) => ({ slug, ...parseTemplate(conditions) }))
      .filter(({ variables }) => variables.some((name) => name === 'householdId' || name === 'eventId'))
      .map(({ slug }) => slug)
      .sort();

    expect(unrenderable).toEqual([]);
  });

  it('binds none of Admin to a scope a global role does not have', async () => {
    // Stronger than the check above and the reason two slugs left the list
    // after review: a condition on a staff role is inert when it names a scope
    // variable, and REDUNDANT when it names `user.id`, because the household or
    // event role whose condition renders identically already carries the slug.
    // `create:household_role` duplicated `HouseholdOwner`/`HouseholdAdmin`;
    // `delete:event`, then scoped to the event's creator, duplicated
    // `EventHost`, which an event's creator is seeded as. Neither granted
    // anything, and neither is scoped that way now (#168, #567). A global role
    // should hold no TEMPLATED conditions at all.
    //
    // A static condition is the one exception, and there is one: restore's
    // (#175), which references nothing and so renders the same in every pass.
    // Named exactly rather than allowed by shape, so a second one is a
    // decision someone makes here.
    const role = await db.client.role.findUniqueOrThrow({
      where: { name: SystemRole.Admin },
      select: { permissions: { select: { permission: { select: { slug: true, conditions: true } } } } },
    });

    const conditioned = role.permissions.filter(
      ({ permission }) => Object.keys((permission.conditions as object | null) ?? {}).length > 0,
    );

    expect(
      conditioned
        .filter(({ permission }) => parseTemplate(permission.conditions).variables.length > 0)
        .map(({ permission }) => permission.slug),
    ).toEqual([]);
    expect(conditioned.map(({ permission }) => permission.slug)).toEqual(['update:household:restore:administer']);
  });

  it('seeds staff restore conditioned on the tombstone, so it can never edit a live household (#175)', async () => {
    // Unconditioned, an `update` on Household held by Admin would let Admin
    // rename any live household: `updateHousehold` scopes its write by the
    // actor's `update` rules. The condition keeps it off every row an edit can
    // reach. Projected and `toEqual`ed for the reason the floor case above gives.
    for (const [slug, riskLevel] of [
      ['update:household:restore:administer', RiskLevel.Critical],
      ['update:household:restore', RiskLevel.Medium],
    ] as const) {
      const row = await permission(slug);

      expect({
        action: row.action,
        subject: row.subject,
        conditions: row.conditions,
        riskLevel: row.riskLevel,
      }).toEqual({
        action: Action.update,
        subject: ResourceType.Household,
        conditions: { deletedAt: { not: null } },
        riskLevel,
      });
    }

    await expect(roleSlugs(SystemRole.Admin)).resolves.toContain('update:household:restore:administer');
    await expect(roleSlugs(SystemRole.Moderator)).resolves.not.toContain('update:household:restore:administer');

    // The owners' slug is granted per household by the delete, never through
    // a role.
    await expect(
      db.client.rolePermission.count({ where: { permission: { slug: 'update:household:restore' } } }),
    ).resolves.toBe(0);
  });

  it('keeps Admin a proper subset of the catalogue, not a derivation of it', async () => {
    const total = await db.client.permission.count({ where: { retiredAt: null } });
    const admin = await roleSlugs(SystemRole.Admin);

    // The retired derivation was `every slug except manage:all`. Anything at
    // or above that count means it came back — counted against live rows, since
    // tombstones would inflate the total and quietly loosen the bound.
    expect(admin.length).toBeLessThan(total - 1);
  });
});

/**
 * The floor, driven. Every assertion here is a status code from the running
 * server, because that is the only thing that distinguishes a grant which
 * authorizes an operation from one that merely passes the route guard.
 *
 * Each test pairs the Admin's result with a plain `User`'s against the same
 * fixture. Without the pair a green test proves nothing: these routes answer
 * 200 for any household member, so an assertion that the Admin succeeded is
 * only evidence of staff authority when an ordinary outsider is refused on the
 * identical request.
 */
describe('staff floor over the wire', () => {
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

  /**
   * A household owned by somebody else, plus an Admin and a plain User who are
   * both strangers to it. Built per test: the isolation sweep truncates actors
   * before each one.
   */
  const foreignHousehold = async () => {
    const [owner, member, admin, outsider] = await Promise.all([
      actors.user(),
      actors.user(),
      actors.admin(),
      actors.user(),
    ]);

    const fixture = await actors.householdWithMembers({
      owner,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });

    return { fixture, owner, admin, outsider, target: fixture.members[0] };
  };

  const { removeMember, leave, transferOwnership, changeRole } = createMemberClient(baseUrl);

  /** Every membership id in a household, so "unchanged" is a comparison rather than a count. */
  const rosterIds = async (householdId: string): Promise<string[]> =>
    (
      await db.client.householdMember.findMany({ where: { householdId }, select: { id: true }, orderBy: { id: 'asc' } })
    ).map((row) => row.id);

  it('lets staff read a roster they are no member of, and refuses an outsider the same read', async () => {
    const { fixture, admin, outsider } = await foreignHousehold();

    // TWO grants authorize this and the test cannot tell them apart, which is
    // worth stating rather than implying: `manage:household_member:administer`
    // is a CASL `manage` and matches every action, and `read:public_content` is
    // a `read` on 'all'. Removing the first leaves this passing — proven by
    // mutation. It is the role change below that isolates the administer grant.
    await request(baseUrl).get(membersPath(fixture.household.id)).set(admin.headers).expect(200);

    await request(baseUrl).get(membersPath(fixture.household.id)).set(outsider.headers).expect(403);
  });

  it("lets staff change a foreign member's role, and refuses an outsider the same write", async () => {
    const { fixture, admin, outsider, target } = await foreignHousehold();
    await changeRole(admin, fixture.household.id, target.member.id, SystemRole.HouseholdAdmin).expect(200);

    await expect(
      db.client.householdRole.findUniqueOrThrow({
        where: { householdMemberId: target.member.id },
        select: { role: { select: { name: true } } },
      }),
    ).resolves.toEqual({ role: { name: SystemRole.HouseholdAdmin } });

    await changeRole(outsider, fixture.household.id, target.member.id, SystemRole.HouseholdAdmin).expect(403);
  });

  it('lets staff remove a member of a household they are no member of, and refuses an outsider the same request', async () => {
    // `manage:household_member:administer` is unconditioned, so it reaches the
    // remove route for every household. The outsider goes first, while the
    // membership still exists to be refused.
    const { fixture, admin, outsider, target } = await foreignHousehold();

    await removeMember(outsider, fixture.household.id, target.member.id).expect(403);

    await removeMember(admin, fixture.household.id, target.member.id).expect(200);

    await expect(rosterIds(fixture.household.id)).resolves.toEqual([fixture.owner.member.id]);
  });

  it("refuses staff who try to remove a household's last owner, and refuses an outsider the same request", async () => {
    // Staff authority gets the request past the route guard, not past the
    // last-owner guard, which reads the household's owners whoever is asking.
    // The route guard answers 403, as it does the outsider, so the Admin's 400
    // means the request reached the last-owner guard.
    const { fixture, admin, outsider } = await foreignHousehold();
    const before = await rosterIds(fixture.household.id);

    await removeMember(outsider, fixture.household.id, fixture.owner.member.id).expect(403);

    const refused = await removeMember(admin, fixture.household.id, fixture.owner.member.id);

    expect(refused.status).toBe(400);
    expect(refused.body.message).toEqual(expect.stringContaining(fixture.household.id));
    expect(refused.body.message).toMatch(/transfer ownership/i);
    await expect(rosterIds(fixture.household.id)).resolves.toEqual(before);
  });

  it('resolves …/members/me to the caller even for staff, who hold no membership in the household', async () => {
    // The widest test of the leave route's `userId` pin. Staff conditions
    // render to `{}`, so without the pin the route would delete whichever
    // membership in the household it found first: a 200 that removed somebody
    // else, or a 400 for the last owner. The 404 says it looked for the
    // Admin's own membership and found none, and the route guard would have
    // answered 403, so the request got past it.
    //
    // The message is what shows the leave route answered. Were `DELETE
    // :memberId` ever declared first, it would take this request, pass the
    // same unconditioned grant, look for a membership with the id `me`, and
    // answer a 404 of its own.
    //
    // Unlike its neighbours, this case sends no outsider. What leave answers
    // a user outside the household is still open (#288): 403 for one in no
    // household, 404 for one in another. Pinning either here would decide it.
    const { fixture, admin } = await foreignHousehold();
    const before = await rosterIds(fixture.household.id);

    const refused = await leave(admin, fixture.household.id).expect(404);

    expect(refused.body.message).toBe(`You are not a member of household ${fixture.household.id}`);
    await expect(rosterIds(fixture.household.id)).resolves.toEqual(before);
  });

  it('lets staff soft-delete a foreign household, and refuses an outsider the same delete', async () => {
    const { fixture, admin, outsider } = await foreignHousehold();
    const path = `${HOUSEHOLDS_PATH}/${fixture.household.id}`;

    await request(baseUrl).delete(path).set(outsider.headers).expect(403);

    await request(baseUrl).delete(path).set(admin.headers).expect(200);

    // Soft, not hard: `delete:household:administer` is a `delete` action over a
    // row that survives with `deletedAt` set (#175 restores from here).
    await expect(
      db.client.household.findUniqueOrThrow({
        where: { id: fixture.household.id },
        select: { deletedAt: true },
      }),
    ).resolves.toEqual({ deletedAt: expect.any(Date) });
  });

  it('lets staff restore a foreign household, and refuses an outsider the same restore (#175)', async () => {
    // The owner deletes, so the owner holds a window too. The Admin is no
    // member and holds none; what restores it is the staff slug.
    const { fixture, owner, admin, outsider } = await foreignHousehold();
    const path = `${HOUSEHOLDS_PATH}/${fixture.household.id}`;

    await request(baseUrl).delete(path).set(owner.headers).expect(200);

    await request(baseUrl).post(`${path}/restore`).set(outsider.headers).expect(404);

    await request(baseUrl).post(`${path}/restore`).set(admin.headers).expect(200);

    await expect(
      db.client.household.findUniqueOrThrow({ where: { id: fixture.household.id }, select: { deletedAt: true } }),
    ).resolves.toEqual({ deletedAt: null });
  });

  it('does NOT let the restore grant edit a live household staff are no member of (#175)', async () => {
    // Admin now holds an `update` rule on Household, so the route guard passes
    // where it used to refuse. The condition is what keeps it out: the service
    // scopes the write by `{ deletedAt: { not: null } }` AND its own
    // `deletedAt: null`, which no row satisfies, so the answer is still 403.
    // The owner's 200 is what keeps this from passing merely because the
    // route is broken.
    const { fixture, owner, admin } = await foreignHousehold();
    const path = `${HOUSEHOLDS_PATH}/${fixture.household.id}`;

    await request(baseUrl).patch(path).set(admin.headers).send({ name: 'Renamed by staff' }).expect(403);

    await request(baseUrl).patch(path).set(owner.headers).send({ name: 'Renamed by its owner' }).expect(200);
  });

  it('does NOT let staff transfer ownership of a household they are no member of', async () => {
    // The capability the floor briefly advertised, pinned as the absence it is.
    // A slug for it was seeded and removed: `transferOwnership` refuses any
    // actor who is not an OWNING MEMBER — a membership count before the
    // transaction, an owner-set check inside it — and `updateMemberRole` is no
    // way round that, because `HouseholdOwner` is excluded from
    // `ASSIGNABLE_HOUSEHOLD_ROLES` so every owner transition goes through this
    // one flow (#158). No route performs it for a stranger.
    //
    // 403 and not 404: with the slug gone the Admin holds no `update` on
    // `HouseholdRole`, so the route GATE refuses before the service is reached.
    // While the slug existed this same request got as far as the service and
    // came back 404 from the membership count — which is what made the grant
    // decorative and the gate's documented Owner-only property false at the
    // same time. Both layers are load-bearing; this asserts the outer one, and
    // the owner's 200 below is what keeps the assertion from passing merely
    // because the route is broken.
    const { fixture, owner, admin, target } = await foreignHousehold();

    await transferOwnership(admin, fixture.household.id, target.member.id).expect(403);

    await transferOwnership(owner, fixture.household.id, target.member.id).expect(200);
  });
});
