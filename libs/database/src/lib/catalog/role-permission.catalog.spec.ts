import { Action, Reach, ResourceType, RiskLevel, SystemRole } from '../client';
import { ATTENDANCE_ONLY_RESOURCE_TYPES, isAttendanceOnly } from './attendance-only';
import { parseTemplate } from './catalog-guards';
import { PERMISSION_CATALOG } from './permission.catalog';
import { ROLE_PERMISSION_CATALOG } from './role-permission.catalog';
import { ROLE_CATALOG, ROLE_SCOPE } from './role.catalog';

/**
 * "An accepted friend of the acting user", as a friends rule binds it, written
 * out here rather than taken from the helper the catalog builds it with, so a
 * change to that helper fails this file.
 */
const ACCEPTED_FRIEND_OF_ACTING_USER = {
  OR: [
    { friendshipsRequested: { some: { addresseeId: '{{ user.id }}', status: 'Accepted' } } },
    { friendshipsReceived: { some: { requesterId: '{{ user.id }}', status: 'Accepted' } } },
  ],
};

/**
 * "A block between this User node and the acting user, whichever placed it",
 * as the friends-of-friends rules and the share rule veto it (#496, #810).
 * Written out for the reason `ACCEPTED_FRIEND_OF_ACTING_USER` is.
 */
const BLOCK_WITH_ACTING_USER = {
  OR: [
    { friendshipsRequested: { some: { addresseeId: '{{ user.id }}', status: 'Blocked' } } },
    { friendshipsReceived: { some: { requesterId: '{{ user.id }}', status: 'Blocked' } } },
  ],
};

/**
 * "A friend of a friend of the acting user, with no block between them", as a
 * friends-of-friends rule binds it (#496). Written out for the reason
 * `ACCEPTED_FRIEND_OF_ACTING_USER` is.
 */
const FRIEND_OF_FRIEND_OF_ACTING_USER = {
  OR: [
    { friendshipsRequested: { some: { status: 'Accepted', addressee: { is: ACCEPTED_FRIEND_OF_ACTING_USER } } } },
    { friendshipsReceived: { some: { status: 'Accepted', requester: { is: ACCEPTED_FRIEND_OF_ACTING_USER } } } },
  ],
  NOT: BLOCK_WITH_ACTING_USER,
};

/**
 * "A user the extended network table puts within three friendship steps of the acting
 * user, with no block between them", as an extended network permission binds
 * it (#497). Written out for the reason `ACCEPTED_FRIEND_OF_ACTING_USER` is.
 */
const WITHIN_EXTENDED_NETWORK_OF_ACTING_USER = {
  extendedNetwork: { some: { otherUserId: '{{ user.id }}', steps: { lte: 3 } } },
  NOT: BLOCK_WITH_ACTING_USER,
};

/**
 * "A play someone `user` matches played or ran, and accepted being on", which a
 * play's reach is measured from: not from whoever recorded it, and not from
 * someone named on it who hasn't accepted, or who only watched (#2008). Written
 * out for the reason `ACCEPTED_FRIEND_OF_ACTING_USER` is.
 */
const playedBy = (user: object) => ({
  players: { some: { accepted: true, role: { in: ['Player', 'GameMaster'] }, user: { is: user } } },
});

// Importing the catalog modules IS the positive integrity case: each runs its
// assertions at module scope, so a shipped catalog that violated one would fail
// this file at import. The negative cases live in catalog-integrity.spec.ts.
describe('the shipped catalogs', () => {
  it('seed every SystemRole exactly once, and assign and classify every one of them', () => {
    const systemRoles = Object.values(SystemRole).sort();

    expect(ROLE_CATALOG.map((role) => role.name).sort()).toEqual(systemRoles);
    expect(Object.keys(ROLE_PERMISSION_CATALOG).sort()).toEqual(systemRoles);
    expect(Object.keys(ROLE_SCOPE).sort()).toEqual(systemRoles);
  });

  it('classify the household and event roles as scoped, everything else as global', () => {
    const scoped = Object.entries(ROLE_SCOPE)
      .filter(([, scope]) => scope !== 'global')
      .map(([role]) => role)
      .sort();

    expect(scoped).toEqual(
      [
        SystemRole.HouseholdOwner,
        SystemRole.HouseholdAdmin,
        SystemRole.HouseholdMember,
        SystemRole.HouseholdGuest,
        SystemRole.EventHost,
        SystemRole.EventCoHost,
        SystemRole.EventOrganizer,
        SystemRole.EventModerator,
        SystemRole.EventParticipant,
        SystemRole.EventGuest,
        SystemRole.EventSpectator,
      ].sort(),
    );
  });

  it('bind every template placeholder to an identifier column', () => {
    // Every render-context variable is an identifier — `user.id`, `householdId`,
    // `eventId` — and the compiler cannot tell a placeholder from any other
    // string where a column accepts strings (DateTime, Decimal, Json). So a
    // placeholder belongs under an identifier column and nowhere else: the
    // runtime tripwire for the value-type gap the typed catalog leaves (#234).
    // The column is the nearest enclosing key that is not a Prisma operator,
    // so `id: { equals: … }` is judged by `id`, `createdAt: { in: [ … ] }` by
    // `createdAt`, and a string inside an operator's array is judged too.
    const operators = new Set([
      ...['AND', 'OR', 'NOT'],
      ...['some', 'none', 'every', 'is', 'isNot'],
      ...[
        'equals',
        'in',
        'notIn',
        'not',
        'lt',
        'lte',
        'gt',
        'gte',
        'contains',
        'startsWith',
        'endsWith',
        'search',
        'mode',
      ],
      ...['has', 'hasEvery', 'hasSome', 'isEmpty'],
    ]);
    const isIdentifier = (column: string | undefined): boolean => column === 'id' || column?.endsWith('Id') === true;
    const misplaced: string[] = [];
    const walk = (slug: string, node: unknown, path: string, column: string | undefined): void => {
      if (typeof node === 'string') {
        if (node.includes('{{') && !isIdentifier(column)) {
          misplaced.push(`${slug}: ${path}`);
        }

        return;
      }

      if (Array.isArray(node)) {
        node.forEach((item, index) => walk(slug, item, `${path}[${index}]`, column));
        return;
      }

      if (node === null || typeof node !== 'object') {
        return;
      }

      for (const [key, value] of Object.entries(node)) {
        walk(slug, value, path === '' ? key : `${path}.${key}`, operators.has(key) ? column : key);
      }
    };

    for (const { slug, conditions } of PERMISSION_CATALOG) {
      walk(slug, conditions, '', undefined);
    }

    expect(misplaced).toEqual([]);
  });

  describe('role lists', () => {
    it('grant Owner exactly the wildcard', () => {
      expect(ROLE_PERMISSION_CATALOG[SystemRole.Owner]).toEqual(['manage:all']);
    });

    it('grant AnonymousUser the Public collection, game, platform game and product reads and nothing else', () => {
      // Anyone who opens an anonymous session holds this role, so the list grows
      // one consumer at a time, each driven through its route (#484). Pinned
      // exactly, so an addition is an edit someone makes here on purpose rather
      // than a line that arrives unread. The game and platform game reads serve
      // the game routes and the base games named on the collection rows an
      // anonymous user reads (#1076), and the product read serves
      // `GET /products/:id` (#1571). An anonymous user's event rights are not
      // here: they come from the event role on their attendee row.
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).toEqual([
        'read:game_collection:public',
        'read:game:public',
        'read:platform_game:public',
        'read:product:public',
      ]);
    });

    it('gives an anonymous user no list permission at all (#1241)', () => {
      expect(
        ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser].filter(
          (slug) => slug.endsWith(':list') || slug.includes(':list:'),
        ),
      ).toEqual([]);
    });

    it('lets no household or event role read a list (#1241)', () => {
      const scoped = Object.values(SystemRole).filter((role) => ROLE_SCOPE[role] !== 'global');
      const holders = scoped.filter((role) =>
        ROLE_PERMISSION_CATALOG[role].some((slug) => slug.endsWith(':list') || slug.includes(':list:')),
      );

      expect(scoped.length).toBeGreaterThan(0);
      expect(holders).toEqual([]);
    });

    it('gives only the User role the list permissions, all eight (#1241)', () => {
      const listSlugs = PERMISSION_CATALOG.filter(({ subject }) => subject === ResourceType.List).map(
        ({ slug }) => slug,
      );

      expect(listSlugs.sort()).toEqual(
        [
          'create:list',
          'delete:list',
          'read:list',
          'read:list:extended-network',
          'read:list:friends',
          'read:list:friends-of-friends',
          'read:list:public',
          'update:list',
        ].sort(),
      );
      for (const slug of listSlugs) {
        expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
      }

      // Every other role, global ones included: a staff role holding a list
      // slug would mirror User's, and roles augment rather than mirror.
      const holders = Object.values(SystemRole).filter((role) =>
        ROLE_PERMISSION_CATALOG[role].some((slug) => listSlugs.includes(slug)),
      );
      expect(holders).toEqual([SystemRole.User]);
    });

    it('reads a Public game’s platform games through read:platform_game:public, for anonymous users only (#1076)', () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'read:platform_game:public');

      // A platform game has no reach of its own, so an anonymous user reads it
      // through its game's. Pinned exactly: a lost `reach` would hand anyone
      // with an anonymous session the platform games of every Private game,
      // and a lost `deletedAt` those of a deleted one. `User` already reads
      // every platform game through `read:platform_game`, so it holds no copy.
      expect(entry?.action).toBe(Action.read);
      expect(entry?.subject).toBe(ResourceType.PlatformGame);
      expect(entry?.conditions).toStrictEqual({ game: { is: { deletedAt: null, reach: 'Public' } } });
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).toContain('read:platform_game:public');
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).not.toContain('read:platform_game:public');
    });

    // Asking the DataGateways sends a request upstream on the server's
    // credentials, so it is a grant of its own rather than part of reading
    // games. Every signed-in user holds it. An anonymous user, who may search
    // the game catalog, does not (#1076). A base game's expansions are asked
    // for under the same grant (#1067).
    it('let User ask the DataGateways, and no anonymous user (#1076, #1067)', () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'read:data_gateway:search');

      expect(entry?.action).toBe(Action.read);
      expect(entry?.subject).toBe(ResourceType.DataGatewaySearch);
      expect(entry?.conditions).toBeUndefined();
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain('read:data_gateway:search');
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain('read:data_gateway:search');
    });

    // Whoever follows the server's logs sees what every process writes about
    // everyone, so it is Admin's alone: a Moderator's read of every type would
    // reach it if the grant were a `read` they were also given (#876).
    it("is held by Admin alone, so a Moderator's read of every type does not reach the server's logs (#876)", () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'manage:server_log');
      const holders = Object.values(SystemRole).filter((role) =>
        ROLE_PERMISSION_CATALOG[role].includes('manage:server_log'),
      );

      expect(entry?.action).toBe(Action.manage);
      expect(holders).toEqual([SystemRole.Admin]);
    });

    it('enumerate Admin rather than deriving it from the catalog', () => {
      const admin = ROLE_PERMISSION_CATALOG[SystemRole.Admin];

      expect(admin).not.toContain('manage:all');

      // The point of enumerating (#244): a new catalog slug reaches Admin only
      // when someone adds it here. The derivation it replaced handed over every
      // slug but one, 77 of them templated on a household or event that Admin's
      // render pass never supplies, so they were inert and nothing said so.
      expect(admin.length).toBeLessThan(PERMISSION_CATALOG.length - 1);

      expect(admin).toEqual(
        expect.arrayContaining([
          'manage:household_member:administer',
          'delete:household:administer',
          'update:household:restore:administer',
          'manage:privacy_policy',
          'create:store',
          'update:store',
        ]),
      );
    });

    it.each([SystemRole.Admin, SystemRole.Moderator])('give %s no slug bound to a scope it has none of', (roleName) => {
      const templated = ROLE_PERMISSION_CATALOG[roleName]
        .map((slug) => PERMISSION_CATALOG.find((permission) => permission.slug === slug))
        .filter((permission) => parseTemplate(permission?.conditions).variables.length > 0)
        .map((permission) => permission?.slug);

      // A global role arrives through the `roles` pass, which supplies `user`
      // and `role` and nothing else. So a TEMPLATED condition on a staff role
      // is one of exactly two things, and neither belongs: templated on
      // `householdId` or `eventId`, it renders to `''` and matches no row;
      // templated on `user.id`, it grants what the actor's own household or
      // event role already grants, because that role's condition renders
      // identically. Both were shipped and both are gone (#244) —
      // `create:household_role` duplicated `HouseholdOwner`/`HouseholdAdmin`,
      // and `delete:event`, then scoped to the event's creator, duplicated
      // `EventHost`, which an event's creator always is. Both have moved on
      // since: the first is gone (#168), and the second binds to the event's
      // host (#567).
      //
      // A STATIC condition is neither. It references no variable, so it
      // renders the same in every pass, and it narrows an otherwise
      // install-wide grant: the case below is the one that exists.
      //
      // Listed rather than counted, so a failure names the slug.
      expect(templated).toEqual([]);
    });

    it.each([
      [SystemRole.Admin, ['update:household:restore:administer']],
      [SystemRole.Moderator, []],
    ])('give %s exactly the static conditions it is meant to, and no more', (roleName, expected) => {
      // The case above admits static conditions by shape, so this is what
      // stops a second one arriving unread: a static condition still reaches
      // every row it matches on the install. Named, so adding one is an edit
      // made here on purpose.
      const conditionsOf = (slug: string) =>
        PERMISSION_CATALOG.find((permission) => permission.slug === slug)?.conditions;
      const conditioned = ROLE_PERMISSION_CATALOG[roleName].filter(
        (slug) => Object.keys(conditionsOf(slug) ?? {}).length > 0,
      );

      expect(conditioned).toEqual(expected);
    });

    it('condition staff restore on the tombstone, so it can never edit a live household (#175)', () => {
      // The one static condition a staff role holds. Unconditioned, this
      // would be an `update` on every household: `updateHousehold` scopes its
      // write by the actor's `update` rules, so Admin could rename any live
      // household or change who may see it, which #244's floor left out on
      // purpose. With it, the rule and every write path's live filter can
      // never both match.
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;

      expect(conditionsOf('update:household:restore:administer')).toStrictEqual({ deletedAt: { not: null } });
      expect(conditionsOf('update:household:restore')).toStrictEqual({ deletedAt: { not: null } });
    });

    it('assign the per-household restore slug to no role: the delete grants it, one household at a time', () => {
      // Held by a role, it would reach every deleted household that role's
      // pass renders, with no window. It is issued as a `UserPermission`
      // pinned to one household id, with an expiry, by `deleteHousehold`.
      const holders = Object.entries(ROLE_PERMISSION_CATALOG)
        .filter(([, slugs]) => slugs.includes('update:household:restore'))
        .map(([role]) => role);

      expect(holders).toEqual([]);
    });

    it.each([SystemRole.Admin, SystemRole.Moderator])('give %s nothing an ordinary User already holds', (roleName) => {
      const user = new Set(ROLE_PERMISSION_CATALOG[SystemRole.User]);
      const shared = ROLE_PERMISSION_CATALOG[roleName].filter((slug) => user.has(slug));

      // Staff AUGMENT `User` rather than mirroring it. Every signed-in actor is
      // provisioned with `User` and elevation adds a role, so a repeated slug
      // grants nothing and only obscures what staff authority actually is.
      // Listed rather than counted, so a failure names the slug to remove —
      // and the fix is removing it from the staff role, not from `User`.
      expect(shared).toEqual([]);
    });

    it('leaves the createdById-scoped game grants to User, where every creator gets them', () => {
      // An imported game is always public and server-owned; a user-created one
      // may be private and is its creator's to edit or delete. `Admin` looks after
      // the install through the unconditioned pair, which subsumes these.
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(
        expect.arrayContaining(['update:game:own', 'delete:game:own']),
      );
      expect(ROLE_PERMISSION_CATALOG[SystemRole.Admin]).toEqual(expect.arrayContaining(['update:game', 'delete:game']));

      for (const roleName of [SystemRole.Admin, SystemRole.Moderator]) {
        expect(ROLE_PERMISSION_CATALOG[roleName]).not.toContain('update:game:own');
        expect(ROLE_PERMISSION_CATALOG[roleName]).not.toContain('delete:game:own');
      }
    });

    it('let User read its own games, a friend’s that reach friends, everyone’s Public ones and the ones shared with it, and nothing else', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;

      // `User` is held by every signed-in actor, so an unconditioned read here
      // is every private game handed to everyone (#472). Pinned exactly rather
      // than by shape, so a clause that goes missing fails here instead of
      // widening the read unnoticed.
      expect(conditionsOf('read:game')).toStrictEqual({ deletedAt: null, createdById: '{{ user.id }}' });
      expect(conditionsOf('read:game:friends')).toStrictEqual({
        deletedAt: null,
        reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
        createdBy: { is: ACCEPTED_FRIEND_OF_ACTING_USER },
      });
      expect(conditionsOf('read:game:public')).toStrictEqual({ deletedAt: null, reach: 'Public' });
      // A share counts once it is in effect, and a user share only while no
      // block stands between its owner and the recipient (#810). A lost
      // `approvedAt` test would open a waiting share before anyone approved it.
      expect(conditionsOf('read:game:shared')).toStrictEqual({
        deletedAt: null,
        OR: [
          {
            shares: { some: { userId: '{{ user.id }}', approvedAt: { not: null } } },
            createdBy: { is: { NOT: BLOCK_WITH_ACTING_USER } },
          },
          {
            shares: {
              some: {
                approvedAt: { not: null },
                household: { is: { deletedAt: null, members: { some: { userId: '{{ user.id }}' } } } },
              },
            },
          },
        ],
      });
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(
        expect.arrayContaining(['read:game', 'read:game:friends', 'read:game:public', 'read:game:shared']),
      );
    });

    // As the game reads are pinned: `User` is held by every signed-in actor,
    // so a clause that goes missing here hands someone else's product to
    // everyone (#1571). Products have no shares yet (#2038), so no `:shared`.
    it('let User read its own products, a friend’s that reach friends and everyone’s Public ones, and write its own', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;
      const own = { deletedAt: null, createdById: '{{ user.id }}' };

      expect(conditionsOf('read:product')).toStrictEqual(own);
      expect(conditionsOf('read:product:friends')).toStrictEqual({
        deletedAt: null,
        reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
        createdBy: { is: ACCEPTED_FRIEND_OF_ACTING_USER },
      });
      expect(conditionsOf('read:product:friends-of-friends')).toStrictEqual({
        deletedAt: null,
        AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: expect.any(Object) } }],
      });
      expect(conditionsOf('read:product:extended-network')).toStrictEqual({
        deletedAt: null,
        AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: expect.any(Object) } }],
      });
      expect(conditionsOf('read:product:public')).toStrictEqual({ deletedAt: null, reach: 'Public' });
      expect(conditionsOf('update:product:own')).toStrictEqual(own);
      expect(conditionsOf('delete:product:own')).toStrictEqual(own);
      expect(conditionsOf('read:product:shared')).toBeUndefined();

      // The wider circles are exactly Game's.
      expect(conditionsOf('read:product:friends-of-friends')).toStrictEqual(
        conditionsOf('read:game:friends-of-friends'),
      );
      expect(conditionsOf('read:product:extended-network')).toStrictEqual(conditionsOf('read:game:extended-network'));
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(
        expect.arrayContaining(['create:product', 'update:product:own', 'delete:product:own']),
      );
    });

    // Every signed-in user shares the games they created (#810). Pinned
    // exactly, as the game reads are: a lost `createdById` would let anyone
    // share anyone's game, and a lost `householdId: null` would let a user
    // share into any household past its member share policy.
    it('let User share only its own live games with users, list their shares and remove the shares it made', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;

      expect(conditionsOf('create:game_share')).toStrictEqual({
        householdId: null,
        game: { is: { deletedAt: null, createdById: '{{ user.id }}' } },
      });
      expect(conditionsOf('read:game_share:own')).toStrictEqual({ game: { is: { createdById: '{{ user.id }}' } } });
      expect(conditionsOf('delete:game_share')).toStrictEqual({ sharedById: '{{ user.id }}' });
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(
        expect.arrayContaining(['create:game_share', 'read:game_share:own', 'delete:game_share']),
      );
    });

    it('let User read import jobs, and no other job type (#479, #1576)', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;

      // An import job describes public content, so every user reads every
      // import. Pinned exactly: a lost `type` clause would hand every user every
      // job of every type, whatever its payload holds.
      expect(conditionsOf('read:job')).toStrictEqual({ type: { in: ['GameImport', 'ProductImport'] } });
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain('read:job');
    });

    // The server's own plugin reads gate on `installedAt`, a column this grant
    // leaves out, because a type check would pass on it whatever its
    // conditions. So the field list is what keeps every user out of them.
    // Pinned exactly: a server-only column joining it opens those reads, and
    // `installedAt` joining it opens them outright.
    it('let User read installed plugins by their identity columns alone', () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'read:plugin:installed');

      expect(entry?.conditions).toStrictEqual({ uninstalledAt: null });
      expect(entry?.fields).toStrictEqual(['id', 'slug', 'category', 'scope', 'enabled']);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain('read:plugin:installed');
    });

    // Every signed-in user holds it, so a column joining the list is served to
    // every user by the first route that checks `read User` and serves it.
    it('let User read searchable users by the columns search serves, and let no guest read them', () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'read:user:searchable');

      expect(entry?.conditions).toStrictEqual({ banned: false, profile: { is: { isSearchable: true } } });
      expect(entry?.fields).toStrictEqual(['id', 'username', 'firstName', 'lastName']);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain('read:user:searchable');
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain('read:user:searchable');
    });

    // A profile has a reach, and user search composes this read, so a profile
    // that is not `Public` is its owner's alone, in search too (#495). A banned
    // user's profile is their own and staff's alone, as user search already
    // hides them (#840). Pinned exactly, as the game reads are: a lost clause
    // hands every profile to every user.
    it('let User read its own profile, an unbanned friend’s that reaches friends and every unbanned user’s Public one, and let no anonymous user read them', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;

      // A banned user keeps their own profile, so this rule carries no ban
      // clause (#840).
      expect(conditionsOf('read:user:profile:own')).toStrictEqual({ userId: '{{ user.id }}' });
      expect(conditionsOf('read:user:profile:friends')).toStrictEqual({
        reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
        user: { is: { AND: [{ banned: false }, ACCEPTED_FRIEND_OF_ACTING_USER] } },
      });
      expect(conditionsOf('read:user:profile:public')).toStrictEqual({
        reach: 'Public',
        user: { is: { banned: false } },
      });
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(
        expect.arrayContaining(['read:user:profile:own', 'read:user:profile:friends', 'read:user:profile:public']),
      );
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain('read:user:profile:public');
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain('read:user:profile:friends');
    });

    // A home layout is its owner's alone: each slug binds the caller's id, so
    // no grant reaches another user's row (#1830).
    it('let User read, change and remove its own home layout, bound to its id (#1830)', () => {
      const conditionsOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions;
      const ownSlugs = ['read:home_layout:own', 'update:home_layout:own', 'delete:home_layout:own'];

      for (const slug of ownSlugs) {
        expect(conditionsOf(slug)).toStrictEqual({ userId: '{{ user.id }}' });
      }

      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(expect.arrayContaining(ownSlugs));
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain('read:home_layout:own');
    });

    // A user's settings are theirs alone, under a resource type apart from
    // their profile, which others may read (#725).
    it('let User read and change its own settings, bound to its id (#725)', () => {
      const entryOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug);
      const ownSlugs = ['read:user_settings:own', 'update:user_settings:own'];

      for (const slug of ownSlugs) {
        expect(entryOf(slug)?.subject).toBe(ResourceType.UserPreferences);
        expect(entryOf(slug)?.conditions).toStrictEqual({ userId: '{{ user.id }}' });
      }

      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toEqual(expect.arrayContaining(ownSlugs));

      for (const slug of ownSlugs) {
        expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain(slug);
      }
    });

    // The ladder reads upwards: a reach wider than `Friends` still admits a
    // friend. Each of these but the collection rule once tested `Friends`
    // alone, so widening a household or an event to `Public` hid it from the
    // friends who could read it before (#495). The friends permissions admit
    // direct friends at every rung from `Friends` up, and friends of friends
    // and the extended network read through their own (#496, #497).
    const rungsAdmittingFriends = ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'];

    it.each([
      ['read:event:friends', (reach: unknown) => ({ reach })],
      ['read:households:friends', (reach: unknown) => ({ reach })],
      ['read:event_occurrence:friends', (reach: unknown) => ({ event: { is: { reach } } })],
      ['read:event_policy:friends', (reach: unknown) => ({ event: { is: { reach } } })],
      ['read:household_member:friends', (reach: unknown) => ({ household: { is: { reach } } })],
      ['read:game_collection:friends', (reach: unknown) => ({ reach })],
      ['read:list:friends', (reach: unknown) => ({ reach })],
      ['read:user:profile:friends', (reach: unknown) => ({ reach })],
      ['read:game:friends', (reach: unknown) => ({ reach })],
      [
        'read:play:friends',
        (reach: unknown) => ({ reach, audienceLimited: false, ...playedBy(ACCEPTED_FRIEND_OF_ACTING_USER) }),
      ],
    ])('let a friend read through %s at every rung from Friends up', (slug, at) => {
      const entry = PERMISSION_CATALOG.find((candidate) => candidate.slug === slug);

      expect(entry?.conditions).toMatchObject(at({ in: rungsAdmittingFriends }));
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
    });

    // A `Public` event is every signed-in user's to read, with its dates and
    // its policy. An anonymous user is left out: anyone can open an anonymous
    // session (#489), so a grant there would be signed-out access, which is a
    // server setting of its own (#813).
    it.each([
      ['read:event:public', { reach: 'Public' }],
      ['read:event_occurrence:public', { event: { is: { reach: 'Public' } } }],
      ['read:event_policy:public', { event: { is: { reach: 'Public' } } }],
    ])('let every signed-in user, and no anonymous user, read through %s', (slug, conditions) => {
      const entry = PERMISSION_CATALOG.find((candidate) => candidate.slug === slug);

      expect(entry?.conditions).toStrictEqual(conditions);
      expect(entry?.riskLevel).toBe(RiskLevel.Medium);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain(slug);
    });

    // An invitee reads the event they are invited to, with its dates and its
    // policy, so the client shows the invite on its own event screen (#742).
    // Open means `Pending` and not withheld: an accepted invitee reads the
    // event as an attendee, and a withheld invite isn't the invitee's to see.
    // Pinned exactly, as the public reads are: a lost clause hands an event to
    // everyone ever invited to it.
    const openInviteOfActingUser = {
      invites: { some: { inviteeId: '{{ user.id }}', status: 'Pending', withheld: false } },
    };

    it.each([
      ['read:event:invitee', openInviteOfActingUser],
      ['read:event_occurrence:invitee', { event: { is: openInviteOfActingUser } }],
      ['read:event_policy:invitee', { event: { is: openInviteOfActingUser } }],
    ])(
      'let a signed-in user, and no anonymous user, read through %s while their invite is open (#742)',
      (slug, conditions) => {
        const entry = PERMISSION_CATALOG.find((candidate) => candidate.slug === slug);

        expect(entry?.action).toBe(Action.read);
        expect(entry?.conditions).toStrictEqual(conditions);
        expect(entry?.riskLevel).toBe(RiskLevel.Low);
        expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
        expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain(slug);
      },
    );

    // The ladder's order is written in the rules, not in the enum, which
    // Prisma declares alphabetically. So a rung added to `Reach` fails here
    // until someone decides whether it admits a friend.
    it('leave only Private off the rungs that admit a friend', () => {
      expect(Object.values(Reach).filter((rung) => !rungsAdmittingFriends.includes(rung))).toEqual([Reach.Private]);
    });

    // Each sits beside its friends rule and adds to it: a direct friend keeps
    // reading through that one. Pinned exactly, because a lost block clause
    // would let someone the owner blocked step around it through a friend they
    // share (#496). The collection rule keeps the owner's
    // `showCollectionToFriends`, so a wider circle never sees what the narrower
    // one can't.
    //
    // Each admits `FriendsOfFriends` alone, and tests it ahead of the relation
    // in an `AND`, which Prisma emits in that order. The second friendship step
    // runs once per row it reaches, so a reach test after it, or one that also
    // passed `Public` rows, made a list several times slower (#496).
    it.each([
      [
        'read:event:friends-of-friends',
        { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: FRIEND_OF_FRIEND_OF_ACTING_USER } }] },
        RiskLevel.Medium,
      ],
      [
        'read:event_occurrence:friends-of-friends',
        {
          event: {
            is: { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: FRIEND_OF_FRIEND_OF_ACTING_USER } }] },
          },
        },
        RiskLevel.Medium,
      ],
      [
        'read:event_policy:friends-of-friends',
        {
          event: {
            is: { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: FRIEND_OF_FRIEND_OF_ACTING_USER } }] },
          },
        },
        RiskLevel.Medium,
      ],
      [
        'read:user:profile:friends-of-friends',
        {
          AND: [
            { reach: 'FriendsOfFriends' },
            { user: { is: { AND: [{ banned: false }, FRIEND_OF_FRIEND_OF_ACTING_USER] } } },
          ],
        },
        RiskLevel.Medium,
      ],
      [
        'read:game:friends-of-friends',
        {
          deletedAt: null,
          AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: FRIEND_OF_FRIEND_OF_ACTING_USER } }],
        },
        RiskLevel.Low,
      ],
      [
        'read:game_collection:friends-of-friends',
        {
          deletedAt: null,
          AND: [
            { reach: 'FriendsOfFriends' },
            {
              user: {
                is: {
                  AND: [
                    { OR: [{ preferences: null }, { preferences: { is: { showCollectionToFriends: true } } }] },
                    FRIEND_OF_FRIEND_OF_ACTING_USER,
                  ],
                },
              },
            },
          ],
        },
        RiskLevel.Medium,
      ],
      // A list has no collection preference to keep: its own reach is the only
      // say its owner has (#1241).
      [
        'read:list:friends-of-friends',
        { AND: [{ reach: 'FriendsOfFriends' }, { user: { is: FRIEND_OF_FRIEND_OF_ACTING_USER } }] },
        RiskLevel.Medium,
      ],
      // Measured from the people who played it, and shut to everyone not on it
      // when the play is limited (#2008).
      [
        'read:play:friends-of-friends',
        {
          audienceLimited: false,
          AND: [{ reach: 'FriendsOfFriends' }, playedBy(FRIEND_OF_FRIEND_OF_ACTING_USER)],
        },
        RiskLevel.Medium,
      ],
    ])('let a friend of a friend read through %s, with no block between them (#496)', (slug, conditions, risk) => {
      const entry = PERMISSION_CATALOG.find((candidate) => candidate.slug === slug);

      expect(entry?.conditions).toStrictEqual(conditions);
      // Rated as its friends rule is.
      expect(entry?.riskLevel).toBe(risk);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
      expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain(slug);
    });

    // Each sits beside its friends-of-friends permission, admits
    // `ExtendedNetwork` alone and tests it ahead of the relation in an `AND`,
    // as those permissions do and for their reason (#496). The relation is one
    // lookup on the extended network table's key, which a worker job keeps current. The
    // block clause beside it reads the friendships, because the table stores
    // no blocks: lost, it would let someone the owner blocked in through the
    // friends they share, for good. Pinned exactly for that reason (#497). The
    // profile permission keeps the ban test, and the collection permission the
    // owner's `showCollectionToFriends`, as their friends-of-friends
    // permissions do.
    it.each([
      [
        'read:event:extended-network',
        { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: WITHIN_EXTENDED_NETWORK_OF_ACTING_USER } }] },
        RiskLevel.Medium,
      ],
      [
        'read:event_occurrence:extended-network',
        {
          event: {
            is: { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: WITHIN_EXTENDED_NETWORK_OF_ACTING_USER } }] },
          },
        },
        RiskLevel.Medium,
      ],
      [
        'read:event_policy:extended-network',
        {
          event: {
            is: { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: WITHIN_EXTENDED_NETWORK_OF_ACTING_USER } }] },
          },
        },
        RiskLevel.Medium,
      ],
      [
        'read:user:profile:extended-network',
        {
          AND: [
            { reach: 'ExtendedNetwork' },
            { user: { is: { AND: [{ banned: false }, WITHIN_EXTENDED_NETWORK_OF_ACTING_USER] } } },
          ],
        },
        RiskLevel.Medium,
      ],
      [
        'read:game:extended-network',
        {
          deletedAt: null,
          AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: WITHIN_EXTENDED_NETWORK_OF_ACTING_USER } }],
        },
        RiskLevel.Low,
      ],
      [
        'read:game_collection:extended-network',
        {
          deletedAt: null,
          AND: [
            { reach: 'ExtendedNetwork' },
            {
              user: {
                is: {
                  AND: [
                    { OR: [{ preferences: null }, { preferences: { is: { showCollectionToFriends: true } } }] },
                    WITHIN_EXTENDED_NETWORK_OF_ACTING_USER,
                  ],
                },
              },
            },
          ],
        },
        RiskLevel.Medium,
      ],
      [
        'read:list:extended-network',
        { AND: [{ reach: 'ExtendedNetwork' }, { user: { is: WITHIN_EXTENDED_NETWORK_OF_ACTING_USER } }] },
        RiskLevel.Medium,
      ],
      [
        'read:play:extended-network',
        {
          audienceLimited: false,
          AND: [{ reach: 'ExtendedNetwork' }, playedBy(WITHIN_EXTENDED_NETWORK_OF_ACTING_USER)],
        },
        RiskLevel.Medium,
      ],
    ])(
      'let a reader within three friendship steps read through %s, with no block between them (#497)',
      (slug, conditions, risk) => {
        const entry = PERMISSION_CATALOG.find((candidate) => candidate.slug === slug);

        expect(entry?.conditions).toStrictEqual(conditions);
        // Rated as its friends-of-friends permission is.
        expect(entry?.riskLevel).toBe(risk);
        expect(ROLE_PERMISSION_CATALOG[SystemRole.User]).toContain(slug);
        expect(ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]).not.toContain(slug);
      },
    );

    // The friends-of-friends and extended network permissions leave `Public`
    // to these, so the ladder reads upwards across them: a friend of a friend,
    // or someone in the owner's extended network, reads a `Public` item
    // through its public permission, whoever owns it (#496, #497). A model
    // given either permission without a public permission here would hide its
    // `Public` items from them.
    it.each([
      ['read:event:friends-of-friends', 'read:event:public', { reach: 'Public' }],
      [
        'read:event_occurrence:friends-of-friends',
        'read:event_occurrence:public',
        { event: { is: { reach: 'Public' } } },
      ],
      ['read:event_policy:friends-of-friends', 'read:event_policy:public', { event: { is: { reach: 'Public' } } }],
      [
        'read:user:profile:friends-of-friends',
        'read:user:profile:public',
        { reach: 'Public', user: { is: { banned: false } } },
      ],
      ['read:game:friends-of-friends', 'read:game:public', { deletedAt: null, reach: 'Public' }],
      ['read:game_collection:friends-of-friends', 'read:game_collection:public', { deletedAt: null, reach: 'Public' }],
      ['read:list:friends-of-friends', 'read:list:public', { reach: 'Public' }],
      ['read:list:extended-network', 'read:list:public', { reach: 'Public' }],
      ['read:event:extended-network', 'read:event:public', { reach: 'Public' }],
      [
        'read:event_occurrence:extended-network',
        'read:event_occurrence:public',
        { event: { is: { reach: 'Public' } } },
      ],
      ['read:event_policy:extended-network', 'read:event_policy:public', { event: { is: { reach: 'Public' } } }],
      [
        'read:user:profile:extended-network',
        'read:user:profile:public',
        { reach: 'Public', user: { is: { banned: false } } },
      ],
      ['read:game:extended-network', 'read:game:public', { deletedAt: null, reach: 'Public' }],
      ['read:game_collection:extended-network', 'read:game_collection:public', { deletedAt: null, reach: 'Public' }],
      ['read:play:friends-of-friends', 'read:play:public', { audienceLimited: false, reach: 'Public' }],
      ['read:play:extended-network', 'read:play:public', { audienceLimited: false, reach: 'Public' }],
    ])('let every reader of %s read Public items through %s', (rungSlug, publicSlug, conditions) => {
      const holders = (slug: string) =>
        Object.entries(ROLE_PERMISSION_CATALOG)
          .filter(([, slugs]) => slugs.some((held) => held === slug))
          .map(([role]) => role);

      expect(PERMISSION_CATALOG.find(({ slug }) => slug === publicSlug)?.conditions).toStrictEqual(conditions);
      expect(holders(publicSlug)).toEqual(expect.arrayContaining(holders(rungSlug)));
    });

    // A roster shown beyond its members is #231's question, and so is whose
    // block vetoes in a household of many members (#496, #497).
    it('gives households and their rosters no friends-of-friends or extended network permission until #231 decides what they open', () => {
      const slugs = PERMISSION_CATALOG.map(({ slug }) => slug);

      expect(slugs).not.toContain('read:households:friends-of-friends');
      expect(slugs).not.toContain('read:household_member:friends-of-friends');
      expect(slugs).not.toContain('read:households:extended-network');
      expect(slugs).not.toContain('read:household_member:extended-network');
    });

    // A household sees a member's collection through the member's
    // `collectionSharing` and its excluded games, whatever the entry's reach: the
    // reach says who beyond the owner's households sees it (#495).
    it('let a household read a member’s collection whatever its reach', () => {
      const entry = PERMISSION_CATALOG.find(({ slug }) => slug === 'read:game_collection:household');

      expect(entry?.conditions).toBeDefined();
      expect(entry?.conditions).not.toHaveProperty('reach');
      expect(entry?.conditions).toMatchObject({ deletedAt: null, excludedFromHouseholds: expect.anything() });
    });

    it.each(
      Object.entries(ROLE_SCOPE)
        .filter(([, scope]) => scope !== 'global')
        .map(([roleName]) => roleName as SystemRole),
    )('give %s nothing User already holds', (roleName) => {
      // Every signed-in user's ability includes `User`, so a scoped role's copy
      // of one of its slugs grants nothing. Where the condition names the actor,
      // the copy repeats `User`'s clause once per membership or attendance in
      // that ceiling. An anonymous guest's ability does not include `User`;
      // what a guest's event role needs is #488's to decide.
      const userSlugs = ROLE_PERMISSION_CATALOG[SystemRole.User];

      expect(ROLE_PERMISSION_CATALOG[roleName].filter((slug) => userSlugs.includes(slug))).toEqual([]);
    });

    it('give the staff roles no wildcard beyond the read-only one — `manage` on `all` is Owner alone', () => {
      const wildcards = PERMISSION_CATALOG.filter(({ subject }) => subject === 'all').map(({ slug }) => slug);
      const heldBy = (role: SystemRole) => ROLE_PERMISSION_CATALOG[role].filter((slug) => wildcards.includes(slug));

      expect(wildcards).toEqual(['manage:all', 'read:public_content']);
      expect(heldBy(SystemRole.Admin)).toEqual(['read:public_content']);
      expect(heldBy(SystemRole.Moderator)).toEqual(['read:public_content']);
    });

    it('derive HouseholdAdmin from HouseholdOwner minus the owner-only slugs, plus variants that stop at the Member role (#168)', () => {
      const owner = ROLE_PERMISSION_CATALOG[SystemRole.HouseholdOwner];
      const admin = ROLE_PERMISSION_CATALOG[SystemRole.HouseholdAdmin];

      expect(owner.filter((slug) => !admin.includes(slug)).sort()).toEqual([
        'create:household_invite',
        'delete:household',
        'manage:household_member',
        'update:household_invite:revoke',
        'update:household_role:transfer-ownership',
      ]);
      expect(admin.filter((slug) => !owner.includes(slug)).sort()).toEqual([
        'create:household_invite:as-admin',
        'manage:household_member:as-admin',
        'update:household_invite:revoke:as-admin',
      ]);
    });

    // Collection sharing and excluded games are a member's own say over how
    // their games join the household's game pool, whatever their household
    // role (#170). The `userId` pin keeps the grant to the acting
    // user's own membership.
    it.each([
      SystemRole.HouseholdOwner,
      SystemRole.HouseholdAdmin,
      SystemRole.HouseholdMember,
      SystemRole.HouseholdGuest,
    ])('give %s update:household_member:own (#170)', (roleName) => {
      expect(ROLE_PERMISSION_CATALOG[roleName]).toContain('update:household_member:own');
    });

    it('scope update:household_member:own to the acting user’s own membership (#170)', () => {
      expect(PERMISSION_CATALOG.find(({ slug }) => slug === 'update:household_member:own')).toMatchObject({
        action: Action.update,
        subject: ResourceType.HouseholdMember,
        conditions: { userId: '{{ user.id }}', householdId: '{{ householdId }}' },
        riskLevel: RiskLevel.Low,
      });
    });

    it('derive EventCoHost from EventHost minus event deletion only', () => {
      const host = ROLE_PERMISSION_CATALOG[SystemRole.EventHost];
      const coHost = ROLE_PERMISSION_CATALOG[SystemRole.EventCoHost];

      expect(host.filter((slug) => !coHost.includes(slug))).toEqual(['delete:event']);
    });

    // Who lists and revokes an event's invites (#742): the host and co-host
    // through the grants bound to the event, and through the household
    // variants the household roles that invite to the household's events.
    // Revoking rates `Medium`, as the household revoke does.
    const holdersOf = (slug: string) =>
      Object.values(SystemRole)
        .filter((role) => ROLE_PERMISSION_CATALOG[role].some((held) => held === slug))
        .sort();
    const entryOf = (slug: string) => PERMISSION_CATALOG.find((entry) => entry.slug === slug);

    it.each([
      ['read:event_invite', RiskLevel.Low],
      ['update:event_invite:revoke', RiskLevel.Medium],
    ])("give %s to the event's host and co-host alone (#742)", (slug, riskLevel) => {
      expect(entryOf(slug)?.riskLevel).toBe(riskLevel);
      expect(holdersOf(slug)).toEqual([SystemRole.EventCoHost, SystemRole.EventHost]);
    });

    it.each([
      ['read:event_invite:household', RiskLevel.Low],
      ['update:event_invite:revoke:household', RiskLevel.Medium],
    ])("give %s to the household roles that invite to the household's events (#742)", (slug, riskLevel) => {
      expect(entryOf(slug)?.riskLevel).toBe(riskLevel);
      expect(holdersOf(slug)).toEqual(holdersOf('create:event_invite:household'));
      expect(holdersOf(slug)).toEqual([SystemRole.HouseholdAdmin, SystemRole.HouseholdOwner]);
    });

    // An invitee holds no role and reads no attendee until they accept
    // (#742), so neither creating an event with invitees nor inviting to one
    // reaches anyone else's data. The household create stays `Medium`: it
    // shows the event to every member of the household.
    it.each([
      ['create:event', RiskLevel.Low],
      ['create:event_invite', RiskLevel.Low],
      ['create:event_invite:household', RiskLevel.Low],
      ['create:event:household', RiskLevel.Medium],
    ])('rate %s %s (#742)', (slug, riskLevel) => {
      expect(entryOf(slug)?.riskLevel).toBe(riskLevel);
    });

    // A revoke writes the status alone, and whoever may list an event's
    // invites may revoke them: the audience is the list's (#742).
    it.each([
      ['update:event_invite:revoke', 'read:event_invite'],
      ['update:event_invite:revoke:household', 'read:event_invite:household'],
    ])('bind %s to the status, for the audience of %s (#742)', (revoke, read) => {
      expect(entryOf(revoke)).toMatchObject({
        action: Action.update,
        subject: ResourceType.Invite,
        fields: ['status'],
      });
      expect(entryOf(revoke)?.conditions).toStrictEqual(entryOf(read)?.conditions);
      expect(entryOf(read)).toMatchObject({ action: Action.read, subject: ResourceType.Invite });
    });

    // The direct add is a host-level write under every addition mode, so a
    // participant's way into the lineup is a nomination (#1215).
    it('give EventParticipant no create on a lineup game, household-bound or not (#1215)', () => {
      const lineupCreates = PERMISSION_CATALOG.filter(
        ({ action, subject }) => subject === ResourceType.EventGame && action === Action.create,
      ).map(({ slug }) => slug);

      expect(lineupCreates.sort()).toEqual(['create:event_game', 'create:event_game:household']);
      expect(
        ROLE_PERMISSION_CATALOG[SystemRole.EventParticipant].filter((slug) => lineupCreates.includes(slug)),
      ).toEqual([]);
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "give %s no delete on an event or its dates: it edits and cancels the household's events, and deletes only what it hosts (#168, #567)",
      (roleName) => {
        const held = ROLE_PERMISSION_CATALOG[roleName];
        const eventDeletes = PERMISSION_CATALOG.filter(
          ({ slug, action, subject }) =>
            held.includes(slug) &&
            action === Action.delete &&
            (subject === ResourceType.Event || subject === ResourceType.EventOccurrence),
        ).map(({ slug }) => slug);

        expect(eventDeletes).toEqual([]);
        expect(held).toContain('update:event:household');
        expect(held).toContain('update:event_occurrence:cancel:household');
        // They cancel and reopen the household's events, as they can each of
        // its dates, and archiving stays the host's (#795).
        expect(held).toContain('update:event:cancel:household');
        expect(held).not.toContain('update:event:archive');
      },
    );

    it.each([SystemRole.EventHost, SystemRole.EventCoHost])(
      'give %s cancel and archive on its event (#795)',
      (roleName) => {
        expect(ROLE_PERMISSION_CATALOG[roleName]).toEqual(
          expect.arrayContaining(['update:event:cancel', 'update:event:archive']),
        );
      },
    );

    it.each([SystemRole.EventOrganizer, SystemRole.EventModerator])(
      'give %s neither cancel nor archive, though it edits the event (#795)',
      (roleName) => {
        const held = ROLE_PERMISSION_CATALOG[roleName];

        expect(held).not.toContain('update:event:cancel');
        expect(held).not.toContain('update:event:archive');
      },
    );

    // An event chat is read and written only as an attendee of its event
    // (#1543): the event roles are the only holders, and each grant binds the
    // event attended. The ability factory denies these types to every other
    // pass, so a server or household role holding one would be dead weight
    // that reads as authority.
    const attendanceOnlyEntries = PERMISSION_CATALOG.filter(({ subject }) => isAttendanceOnly(subject));

    it('no server or household role holds a permission on an attendance-only type (#1543)', () => {
      const attendanceOnlySlugs: readonly string[] = attendanceOnlyEntries.map(({ slug }) => slug);
      const nonEventRoles = Object.values(SystemRole).filter((role) => ROLE_SCOPE[role] !== 'event');
      const offenders = nonEventRoles.flatMap((role) =>
        ROLE_PERMISSION_CATALOG[role]
          .filter((slug) => attendanceOnlySlugs.includes(slug))
          .map((slug) => `${role}: ${slug}`),
      );

      expect(attendanceOnlySlugs.length).toBeGreaterThan(0);
      expect(nonEventRoles).toEqual(expect.arrayContaining([SystemRole.Admin, SystemRole.HouseholdOwner]));
      expect(offenders).toEqual([]);
    });

    it('every permission on an attendance-only type binds eventId (#1543)', () => {
      const unbound = attendanceOnlyEntries
        .filter(({ conditions }) => !JSON.stringify(conditions ?? {}).includes('{{ eventId }}'))
        .map(({ slug }) => slug);

      expect(ATTENDANCE_ONLY_RESOURCE_TYPES.length).toBeGreaterThan(0);
      expect(attendanceOnlyEntries.length).toBeGreaterThan(0);
      expect(unbound).toEqual([]);
    });

    // The catalog is the attendance ceiling: every attending role reads,
    // posts, and edits and deletes its own messages. Which of them may post
    // (a spectator, an RSVP level) is the chat's access check, on the event's
    // policy (#1544). Removing someone else's message is the host's, the
    // co-host's and the event moderator's (#1543).
    it.each([
      ['read:event_chat_message', Action.read, RiskLevel.Medium],
      ['create:event_chat_message', Action.create, RiskLevel.Low],
      ['update:event_chat_message:own', Action.update, RiskLevel.Low],
      ['delete:event_chat_message:own', Action.delete, RiskLevel.Low],
    ])('give %s to every event role, bound to the event attended (#1543)', (slug, action, riskLevel) => {
      const ownsTheRow = slug.endsWith(':own');

      expect(entryOf(slug)).toMatchObject({ action, subject: ResourceType.EventChatMessage, riskLevel });
      expect(entryOf(slug)?.conditions).toStrictEqual(
        ownsTheRow ? { eventId: '{{ eventId }}', authorId: '{{ user.id }}' } : { eventId: '{{ eventId }}' },
      );
      expect(holdersOf(slug)).toEqual(
        Object.values(SystemRole)
          .filter((role) => ROLE_SCOPE[role] === 'event')
          .sort(),
      );
    });

    it("give delete:event_chat_message, on anyone's message in the event, to the host, co-host and event moderator alone (#1543)", () => {
      expect(entryOf('delete:event_chat_message')).toMatchObject({
        action: Action.delete,
        subject: ResourceType.EventChatMessage,
        riskLevel: RiskLevel.Medium,
      });
      // Exactly the event: an author condition would narrow it to their own.
      expect(entryOf('delete:event_chat_message')?.conditions).toStrictEqual({ eventId: '{{ eventId }}' });
      expect(holdersOf('delete:event_chat_message')).toEqual(
        [SystemRole.EventCoHost, SystemRole.EventHost, SystemRole.EventModerator].sort(),
      );
    });

    // Opening, ending and reopening a date run the night, which is the hosts'
    // to do (#1747). An event moderator keeps to the chat, and a household's
    // roles gain nothing on the night, so neither holds it, and nothing on a
    // household binds it (#1746).
    it('give update:event_occurrence:open to the host, co-host and organizer alone, bound to the event (#1747)', () => {
      expect(entryOf('update:event_occurrence:open')).toMatchObject({
        action: Action.update,
        subject: ResourceType.EventOccurrence,
        riskLevel: RiskLevel.Medium,
        fields: ['openedAt', 'openedById', 'endedAt', 'endedById', 'reopenedAt', 'reopenedById'],
      });
      expect(entryOf('update:event_occurrence:open')?.conditions).toStrictEqual({ eventId: '{{ eventId }}' });
      expect(holdersOf('update:event_occurrence:open')).toEqual(
        [SystemRole.EventCoHost, SystemRole.EventHost, SystemRole.EventOrganizer].sort(),
      );
      expect(
        PERMISSION_CATALOG.map(({ slug }) => slug).filter((slug) => slug.startsWith('update:event_occurrence:open')),
      ).toEqual(['update:event_occurrence:open']);
    });

    // The routes check the column each writes, so a grant listing one of the
    // open's columns, or listing none at all, would pass them. The edit and
    // status permissions list none of these, and none of the open's columns
    // is `status` (#979, #1747).
    it("keep every other update on a date off the open's columns, and every update on a date bound to columns (#1747)", () => {
      const openFields: readonly string[] = entryOf('update:event_occurrence:open')?.fields ?? [];
      const otherUpdates = PERMISSION_CATALOG.filter(
        ({ action, subject, slug }) =>
          subject === ResourceType.EventOccurrence &&
          action === Action.update &&
          slug !== 'update:event_occurrence:open',
      );

      expect(openFields).not.toContain('status');
      expect(otherUpdates.length).toBeGreaterThan(0);
      expect(otherUpdates.filter(({ fields }) => fields === undefined || fields.length === 0)).toEqual([]);
      expect(
        otherUpdates.flatMap(({ slug, fields = [] }) =>
          fields.filter((field) => openFields.includes(field)).map((field) => `${slug}: ${field}`),
        ),
      ).toEqual([]);
    });

    describe('check-ins to a date (#1748)', () => {
      const EVENT_ROLES = Object.values(SystemRole)
        .filter((role) => ROLE_SCOPE[role] === 'event')
        .sort();
      const DATE_IN_EVENT = { occurrence: { is: { eventId: '{{ eventId }}' } } };

      // Every role that attends an event checks itself in, the hosts included,
      // and only on its own attendee row in the event the role was rendered
      // for: bound to the user alone, a role held in one event would check its
      // holder in to a date of any other event they attend (#432, #458). The
      // date is bound to the same event, so the rule refuses an attendee row
      // of one event checking in to another event's date (#1748).
      it('give create:event_check_in:self to every event role, on their own attendee row and a date of the event (#1748)', () => {
        expect(entryOf('create:event_check_in:self')).toMatchObject({
          action: Action.create,
          subject: ResourceType.EventCheckIn,
          riskLevel: RiskLevel.Low,
        });
        expect(entryOf('create:event_check_in:self')?.conditions).toStrictEqual({
          attendee: { is: { userId: '{{ user.id }}', eventId: '{{ eventId }}' } },
          occurrence: { is: { eventId: '{{ eventId }}' } },
        });
        expect(EVENT_ROLES).toEqual(
          [
            SystemRole.EventCoHost,
            SystemRole.EventGuest,
            SystemRole.EventHost,
            SystemRole.EventModerator,
            SystemRole.EventOrganizer,
            SystemRole.EventParticipant,
            SystemRole.EventSpectator,
          ].sort(),
        );
        expect(holdersOf('create:event_check_in:self')).toEqual(EVENT_ROLES);
      });

      // The hosts check in anyone on the list, and undo any check-in. An event
      // moderator keeps to the chat, and a household's roles gain nothing on
      // the night, so neither holds them (#1746).
      it.each([
        ['create:event_check_in', Action.create],
        ['delete:event_check_in', Action.delete],
      ])('give %s to the host, co-host and organizer alone, bound to a date of the event (#1748)', (slug, action) => {
        expect(entryOf(slug)).toMatchObject({
          action,
          subject: ResourceType.EventCheckIn,
          riskLevel: RiskLevel.Medium,
        });
        expect(entryOf(slug)?.conditions).toStrictEqual(DATE_IN_EVENT);
        expect(holdersOf(slug)).toEqual(
          [SystemRole.EventCoHost, SystemRole.EventHost, SystemRole.EventOrganizer].sort(),
        );
      });

      // Check-ins are read as widely as the attendee list, and no wider
      // (#1746): the roles that hold each check-in read are exactly the roles
      // that read the attendees, through the attendee read or the manage that
      // covers it, so a change to either list fails here until the other
      // follows. A household owner and admin read the attendees only through
      // their manage grant (#1748).
      it.each([
        ['read:event_check_in', ['read:event_attendee', 'manage:event_attendee'], DATE_IN_EVENT],
        [
          'read:event_check_in:household',
          ['read:event_attendee:household', 'manage:event_attendee:household'],
          { occurrence: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
        ],
      ])(
        'give %s to exactly the roles that read the attendees through %j (#1748)',
        (slug, attendeeReads, conditions) => {
          const attendeeReaders = [...new Set(attendeeReads.flatMap((read) => holdersOf(read)))].sort();

          expect(entryOf(slug)).toMatchObject({
            action: Action.read,
            subject: ResourceType.EventCheckIn,
            riskLevel: RiskLevel.Medium,
          });
          expect(entryOf(slug)?.conditions).toStrictEqual(conditions);
          expect(attendeeReads.map((read) => entryOf(read)?.subject)).toEqual([
            ResourceType.EventAttendee,
            ResourceType.EventAttendee,
          ]);
          expect(attendeeReaders.length).toBeGreaterThan(0);
          expect(holdersOf(slug)).toEqual(attendeeReaders);
        },
      );

      // The household owner and admin read the attendees through the manage
      // alone, so they are the case the attendee read by itself would miss.
      it('give read:event_check_in:household to the household owner and admin, who manage the attendees (#1748)', () => {
        expect(holdersOf('read:event_check_in:household')).toEqual(
          [SystemRole.HouseholdAdmin, SystemRole.HouseholdMember, SystemRole.HouseholdOwner].sort(),
        );
      });

      it('name no other permission on a check-in (#1748)', () => {
        expect(
          PERMISSION_CATALOG.filter(({ subject }) => subject === ResourceType.EventCheckIn)
            .map(({ slug }) => slug)
            .sort(),
        ).toEqual(
          [
            'create:event_check_in',
            'create:event_check_in:self',
            'delete:event_check_in',
            'read:event_check_in',
            'read:event_check_in:household',
          ].sort(),
        );
      });

      // A household's members read check-ins as they read the attendee list,
      // so the type can't be attendance-only: the ability factory would deny
      // it to the household pass (#1543).
      it('leave a check-in off the attendance-only types, as the attendee is (#1748)', () => {
        expect(isAttendanceOnly(ResourceType.EventCheckIn)).toBe(false);
        expect(isAttendanceOnly(ResourceType.EventAttendee)).toBe(false);
      });
    });

    it('grant create on household roles to nobody: adding a member writes its role row itself (#168)', () => {
      const creates = PERMISSION_CATALOG.filter(
        ({ action, subject }) => subject === ResourceType.HouseholdRole && action === Action.create,
      ).map(({ slug }) => slug);

      expect(creates).toEqual([]);
    });

    it("no role holds a permission on the permission catalog's own tables (#772)", () => {
      const catalogTables = ['Permission', 'Role', 'RolePermission'];

      // The three are resource types, so a route can name them; the Owner's
      // manage:all is what reaches them and no role is given a slug on them.
      for (const table of catalogTables) {
        expect(Object.values(ResourceType)).toContain(table);
      }

      const subjectOf = new Map(PERMISSION_CATALOG.map(({ slug, subject }) => [slug, subject as string]));
      const offenders = Object.entries(ROLE_PERMISSION_CATALOG).flatMap(([roleName, slugs]) =>
        slugs.filter((slug) => catalogTables.includes(subjectOf.get(slug) ?? '')).map((slug) => `${roleName}: ${slug}`),
      );

      expect(offenders).toEqual([]);
      expect(PERMISSION_CATALOG.filter(({ subject }) => catalogTables.includes(subject))).toEqual([]);
    });

    describe('what reaches the permission catalog tables besides the Owner (#772)', () => {
      const catalogTablesOrWildcard: readonly string[] = ['Permission', 'Role', 'RolePermission', 'all'];
      const actionOf = new Map<string, { action: Action; subject: string }>(
        PERMISSION_CATALOG.map(({ slug, action, subject }) => [slug, { action, subject }]),
      );

      // Staff may READ these tables through the `all` wildcard, as they read
      // every type: that is by design, and only the Owner EDITS them (#772).
      // So read on `all` is the one exception; any other action on one of the
      // tables, or on `all`, held by a non-Owner role is a write reaching them
      // through a wildcard.
      function writesReaching(catalog: Readonly<Record<string, readonly string[]>>): string[] {
        return Object.entries(catalog)
          .filter(([roleName]) => roleName !== SystemRole.Owner)
          .flatMap(([roleName, slugs]) =>
            slugs
              .filter((slug) => {
                const held = actionOf.get(slug);
                return (
                  held !== undefined && catalogTablesOrWildcard.includes(held.subject) && held.action !== Action.read
                );
              })
              .map((slug) => `${roleName}: ${slug}`),
          );
      }

      it('is read only, for every role but the Owner', () => {
        expect(writesReaching(ROLE_PERMISSION_CATALOG)).toEqual([]);
      });

      it('would catch a write on the wildcard, so the check is not vacuous', () => {
        expect(writesReaching({ ...ROLE_PERMISSION_CATALOG, [SystemRole.Moderator]: ['manage:all'] })).toEqual([
          'Moderator: manage:all',
        ]);
        expect(writesReaching({ [SystemRole.Owner]: ['manage:all'] })).toEqual([]);
      });
    });
  });
});
