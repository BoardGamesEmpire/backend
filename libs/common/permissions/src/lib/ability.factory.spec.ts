import type { PluginUnit } from '@bge/actor-context';
import type { Permission, PermissionSlug, PluginUnitGrantScope, RoleScope } from '@bge/database';
import {
  Action,
  InviteStatus,
  isAttendanceOnly,
  MemberInvitePolicy,
  PERMISSION_CATALOG,
  PermissionOwner,
  PlayNoteSharing,
  PLUGIN_UNIT_RENDER_VARIABLES,
  PluginGrantScope,
  RENDER_CONTEXT_VARIABLES,
  ResourceType,
  RiskLevel,
  ROLE_PERMISSION_CATALOG,
  ROLE_SCOPE,
  SystemRole,
} from '@bge/database';
import { catalogPermission } from '@bge/testing';
import { subject } from '@casl/ability';
import { accessibleBy } from '@casl/prisma';
import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { AbilityFactory } from './ability.factory';
import { PluginAbilityRenderRejectionError } from './errors/plugin-ability-render-rejection.error';
import type {
  ApiKeyScopeWithPermission,
  ApikeyWithScopes,
  AppAbility,
  PluginGrantSnapshot,
  RoleWithPermissions,
  Subjects,
  UserPermissionWithPermission,
  UserWithRoles,
} from './interfaces';

describe('AbilityFactory', () => {
  let factory: AbilityFactory;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AbilityFactory],
    }).compile();

    factory = module.get(AbilityFactory);
  });

  describe('createForApiKeyActor (#723, #266)', () => {
    const readHousehold = catalogPermission('read:household');
    const owner = makeUser({
      householdMember: [{ householdId: 'hh-A', role: makeRole('HouseholdMember', [readHousehold]) }],
    });

    it("returns the given owner ability first, and the key's second", () => {
      const ownerAbility = factory.createForUser(owner);

      const [first, second] = factory.createForApiKeyActor(owner, makeApiKey([makeScope(readHousehold)]), ownerAbility);

      expect(first).toBe(ownerAbility);
      expect(second.can(Action.read, asEntity('Household', { id: 'hh-A' }))).toBe(true);
      expect(second.can(Action.read, asEntity('Household', { id: 'hh-B' }))).toBe(false);
    });

    it("builds the owner's ability from the same graph when none is given", () => {
      const [first] = factory.createForApiKeyActor(owner, makeApiKey([makeScope(readHousehold)]));

      expect(first.can(Action.read, asEntity('Household', { id: 'hh-A' }))).toBe(true);
    });

    // A key whose owner is gone has no context to render a key scope in (#266).
    it('a null owner gives a deny-all key', () => {
      const [first, second] = factory.createForApiKeyActor(null, makeApiKey([makeScope(readHousehold)]));

      expect(first.rules).toHaveLength(0);
      expect(second.rules).toHaveLength(0);
      expect(second.can(Action.read, 'Household')).toBe(false);
    });
  });

  // A key scope keeps its permission's conditions, rendered in each context
  // where the key's owner holds that permission, as the owner's own rule
  // renders there (#266).
  describe('createForApiKey (#266)', () => {
    let warn: jest.SpyInstance;
    let debug: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
      debug.mockRestore();
    });

    const publicGame = { deletedAt: null, reach: 'Public', createdById: 'someone-else' };
    const ownersPrivateGame = { deletedAt: null, reach: 'Private', createdById: 'owner-1' };

    it('denies everything for a key with no scopes', () => {
      const owner = makeUser({ roles: [makeRole('User', [catalogPermission('read:game:public')])] });

      const ability = factory.createForApiKey(owner, makeApiKey([]));

      expect(permissionRules(ability)).toHaveLength(0);
      expect(ability.can(Action.read, 'Game')).toBe(false);
    });

    it("a key scoped to read:game:public reads a Public game and not its owner's Private one (#266)", () => {
      const readGame = catalogPermission('read:game');
      const readGamePublic = catalogPermission('read:game:public');
      const owner = makeUser({ id: 'owner-1', roles: [makeRole('User', [readGame, readGamePublic])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readGamePublic)]));

      expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(true);
      expect(ability.can(Action.read, asEntity('Game', ownersPrivateGame))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('Game')).toEqual({ OR: [{ deletedAt: null, reach: 'Public' }] });
      // The owner reads it, so the key's own rule is what keeps it out.
      expect(factory.createForUser(owner).can(Action.read, asEntity('Game', ownersPrivateGame))).toBe(true);
    });

    it('renders a household permission once per membership that grants it', () => {
      const readHousehold = catalogPermission('read:household');
      const owner = makeUser({
        householdMember: [
          { householdId: 'hh-A', role: makeRole('HouseholdMember', [readHousehold]) },
          { householdId: 'hh-B', role: makeRole('HouseholdAdmin', [readHousehold]) },
          { householdId: 'hh-C', role: makeRole('HouseholdGuest', [catalogPermission('read:household_member')]) },
        ],
      });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readHousehold)]));

      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-A' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-B' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-C' }))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('Household')).toEqual({ OR: [{ id: 'hh-B' }, { id: 'hh-A' }] });
    });

    // Spreading the pin into `{ id: '{{ householdId }}', ... }` would replace
    // the household the owner holds the permission in with the pinned one.
    it('ANDs a key-scope pin with a condition that names id', () => {
      const updateHousehold = catalogPermission('update:household');
      const owner = makeUser({
        id: 'owner-1',
        householdMember: [{ householdId: 'hh-A', role: makeRole('HouseholdAdmin', [updateHousehold]) }],
      });
      const adminRoster = { members: [{ userId: 'owner-1', role: { role: { name: 'HouseholdAdmin' } } }] };

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(updateHousehold, 'hh-B')]));

      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-A', ...adminRoster }))).toBe(false);
      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-B', ...adminRoster }))).toBe(false);
      expect(accessibleBy(ability, Action.update).ofType('Household')).toEqual({
        OR: [
          {
            AND: [
              {
                id: 'hh-A',
                members: {
                  some: {
                    userId: 'owner-1',
                    role: { is: { role: { is: { name: { in: ['HouseholdOwner', 'HouseholdAdmin'] } } } } },
                  },
                },
              },
              { id: 'hh-B' },
            ],
          },
        ],
      });
    });

    it('a pin over a condition that names id reaches the household both name', () => {
      const readHousehold = catalogPermission('read:household');
      const owner = makeUser({
        householdMember: [
          { householdId: 'hh-A', role: makeRole('HouseholdMember', [readHousehold]) },
          { householdId: 'hh-B', role: makeRole('HouseholdMember', [readHousehold]) },
        ],
      });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readHousehold, 'hh-A')]));

      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-A' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-B' }))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('Household')).toEqual({
        OR: [{ AND: [{ id: 'hh-B' }, { id: 'hh-A' }] }, { AND: [{ id: 'hh-A' }, { id: 'hh-A' }] }],
      });
    });

    it("carries a direct permission's own pin, ANDed with its conditions", () => {
      const readHouseholds = catalogPermission('read:households');
      const owner = makeUser({
        id: 'owner-1',
        permissions: [grantOf(readHouseholds, { resourceType: ResourceType.Household, resourceId: 'hh-9' })],
      });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readHouseholds)]));

      expect(permissionRules(ability)).toHaveLength(1);
      expect(permissionRules(ability)[0].conditions).toEqual({
        AND: [{ members: { some: { userId: 'owner-1' } } }, { id: 'hh-9' }],
      });
    });

    it('keeps a pin on a type-level permission', () => {
      const readPlugins = makePermission({ action: Action.read, subject: 'Plugin', conditions: {} });
      const owner = makeUser({ roles: [makeRole('Admin', [readPlugins])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readPlugins, 'plugin-1')]));

      expect(permissionRules(ability)).toHaveLength(1);
      expect(permissionRules(ability)[0].conditions).toEqual({ id: 'plugin-1' });
      expect(ability.can(Action.read, asEntity('Plugin', { id: 'plugin-1' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('Plugin', { id: 'plugin-2' }))).toBe(false);
    });

    it('leaves a type-level permission held by a server role unconditioned', () => {
      const readPlugins = makePermission({ action: Action.read, subject: 'Plugin', conditions: {} });
      const owner = makeUser({ roles: [makeRole('Admin', [readPlugins])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readPlugins)]));

      expect(permissionRules(ability)).toHaveLength(1);
      expect(permissionRules(ability)[0].conditions).toBeUndefined();
      expect(ability.can(Action.read, 'Plugin')).toBe(true);
      expect(ability.can(Action.read, 'Event')).toBe(false);
    });

    // A catalog edit can leave a granted permission naming a variable its
    // holder's context lacks. That rule goes, and the key keeps working.
    it("drops an allow scope whose condition names householdId, which none of its contexts supply, warns once, and keeps the key's other scopes (#266)", () => {
      const readHouseholdMember = catalogPermission('read:household_member');
      const readGamePublic = catalogPermission('read:game:public');
      const owner = makeUser({
        roles: [makeRole('User', [readGamePublic])],
        permissions: [grantOf(readHouseholdMember, { resourceType: ResourceType.HouseholdMember })],
      });

      const ability = factory.createForApiKey(
        owner,
        makeApiKey([makeScope(readHouseholdMember), makeScope(readGamePublic)]),
      );

      expect(permissionRules(ability).map(({ subject }) => subject)).toEqual(['Game']);
      expect(ability.can(Action.read, 'HouseholdMember')).toBe(false);
      expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('key-1'));
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining(readHouseholdMember.id));
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('householdId'));
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining("the owner's direct permission"));
    });

    // One context renders and another's condition names a variable it lacks:
    // the key still reaches what the owner holds, so the skipped context is a
    // debug line, not a warning.
    it("keeps a membership's rule when a direct permission over the same permission can't render, and logs that only at debug (#266)", () => {
      const readOwnHousehold = makePermission({
        action: Action.read,
        subject: 'Household',
        conditions: { id: '{{ householdId }}' },
      });
      const owner = makeUser({
        householdMember: [{ householdId: 'hh-A', role: makeRole('HouseholdMember', [readOwnHousehold]) }],
        permissions: [grantOf(readOwnHousehold, { resourceType: ResourceType.Household })],
      });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readOwnHousehold)]));

      expect(permissionRules(ability)).toHaveLength(1);
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-A' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-B' }))).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledTimes(1);
      expect(debug.mock.calls[0][0]).toEqual(expect.stringContaining(readOwnHousehold.id));
      expect(debug.mock.calls[0][0]).toEqual(expect.stringContaining("the owner's direct permission"));
    });

    it("names the household in the log line when a membership's rule is dropped (#266)", () => {
      const readMemberOfEvent = makePermission({
        action: Action.read,
        subject: 'Event',
        conditions: { id: '{{ eventId }}' },
      });
      const owner = makeUser({
        householdMember: [{ householdId: 'hh-A', role: makeRole('HouseholdMember', [readMemberOfEvent]) }],
      });

      factory.createForApiKey(owner, makeApiKey([makeScope(readMemberOfEvent)]));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('householdId hh-A'));
    });

    // A household or event context also carries `role`, so the log names a
    // context by what gives the owner the permission there, not by its keys.
    it('names the server role and the event in one warning for a scope dropped in both (#266)', () => {
      const readOwnHousehold = makePermission({
        action: Action.read,
        subject: 'Household',
        conditions: { id: '{{ householdId }}' },
      });
      const owner = makeUser({
        roles: [makeRole('User', [readOwnHousehold])],
        eventsAttended: [{ eventId: 'ev-1', role: makeRole('EventGuest', [readOwnHousehold]) }],
      });

      factory.createForApiKey(owner, makeApiKey([makeScope(readOwnHousehold)]));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining("the owner's server role User"));
      expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining("the owner's event attendance (eventId ev-1)"));
      expect(debug).not.toHaveBeenCalled();
    });

    // A blank pin is still a pin: `{ id: '' }` matches no row, so it fails closed.
    it('a key scope with a blank resourceId reaches no row (#266)', () => {
      const readPlugins = makePermission({ action: Action.read, subject: 'Plugin', conditions: {} });
      const owner = makeUser({ roles: [makeRole('Admin', [readPlugins])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readPlugins, '')]));

      expect(permissionRules(ability)[0].conditions).toEqual({ id: '' });
      expect(ability.can(Action.read, asEntity('Plugin', { id: 'plugin-1' }))).toBe(false);
    });

    // The permission row can flip between the owner graph's load and the
    // key's; a denial's conditions must not become a `can`.
    it("builds no rule from the owner graph's copy of a permission that has turned into a denial (#266)", () => {
      const readEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {} });
      const flipped = { ...readEveryGame, inverted: true };
      const owner = makeUser({ roles: [makeRole('User', [flipped])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readEveryGame)]));

      expect(permissionRules(ability)).toHaveLength(0);
      expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
    });

    // The direct permission's pin, the key scope's pin and the permission's
    // conditions all narrow the same rule.
    it("ANDs a direct permission's pin, a key scope's pin and the permission's conditions (#266)", () => {
      const readPublicGame = makePermission({ action: Action.read, subject: 'Game', conditions: { reach: 'Public' } });
      const holder = (grantPin: string) =>
        makeUser({
          permissions: [grantOf(readPublicGame, { resourceType: ResourceType.Game, resourceId: grantPin })],
        });

      const distinct = factory.createForApiKey(holder('g-grant'), makeApiKey([makeScope(readPublicGame, 'g-key')]));

      expect(permissionRules(distinct)).toHaveLength(1);
      expect(permissionRules(distinct)[0].conditions).toEqual({
        AND: [{ reach: 'Public' }, { id: 'g-grant' }, { id: 'g-key' }],
      });
      expect(distinct.can(Action.read, asEntity('Game', { id: 'g-grant', reach: 'Public' }))).toBe(false);
      expect(distinct.can(Action.read, asEntity('Game', { id: 'g-key', reach: 'Public' }))).toBe(false);

      const same = factory.createForApiKey(holder('g-1'), makeApiKey([makeScope(readPublicGame, 'g-1')]));

      expect(same.can(Action.read, asEntity('Game', { id: 'g-1', reach: 'Public' }))).toBe(true);
      expect(same.can(Action.read, asEntity('Game', { id: 'g-1', reach: 'Private' }))).toBe(false);
      expect(same.can(Action.read, asEntity('Game', { id: 'g-2', reach: 'Public' }))).toBe(false);
    });

    // No catalog row is like this; a row written some other way fails closed.
    it("drops an allow scope whose conditions aren't an object, and logs it", () => {
      const listShaped = makePermission({ action: Action.read, subject: 'Game', conditions: ['Public'] });
      const owner = makeUser({ roles: [makeRole('User', [listShaped])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(listShaped)]));

      expect(permissionRules(ability)).toHaveLength(0);
      expect(ability.can(Action.read, 'Game')).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(listShaped.id));
    });

    // Which permissions a key holds is fixed when it's made; the owner no
    // longer holding one is not an error.
    it("builds no rule for a permission the owner doesn't hold", () => {
      const owner = makeUser({ roles: [makeRole('User', [catalogPermission('read:game:public')])] });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(catalogPermission('read:household'))]));

      expect(permissionRules(ability)).toHaveLength(0);
      expect(ability.can(Action.read, 'Household')).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    describe('a key scope over a denial', () => {
      const readEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {} });

      it('a denial carries its conditions onto the cannot', () => {
        const denyPrivate = makePermission({
          action: Action.read,
          subject: 'Game',
          conditions: { reach: 'Private' },
          inverted: true,
        });
        const owner = makeUser({ id: 'owner-1', roles: [makeRole('User', [readEveryGame])] });

        const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readEveryGame), makeScope(denyPrivate)]));

        expect(permissionRules(ability).find(({ inverted }) => inverted)).toMatchObject({
          conditions: { reach: 'Private' },
        });
        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(true);
        expect(ability.can(Action.read, asEntity('Game', ownersPrivateGame))).toBe(false);
      });

      // `{ id: '' }` would deny no row, so a blank pin on a denial must deny
      // the whole subject rather than nothing.
      it('a denial with a blank resourceId denies every row of its subject (#266)', () => {
        const denyEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {}, inverted: true });
        const owner = makeUser({ id: 'owner-1', roles: [makeRole('User', [readEveryGame])] });

        const ability = factory.createForApiKey(
          owner,
          makeApiKey([makeScope(readEveryGame), makeScope(denyEveryGame, '')]),
        );

        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
        expect(ability.can(Action.read, asEntity('Game', ownersPrivateGame))).toBe(false);
      });

      // A denial only narrows, so it goes wherever the owner might act,
      // whether or not the owner holds it there.
      it('renders a denial in every context the owner has, held or not', () => {
        const deleteEveryHousehold = makePermission({ action: Action.delete, subject: 'Household', conditions: {} });
        const denyOwnHousehold = makePermission({
          action: Action.delete,
          subject: 'Household',
          conditions: { id: '{{ householdId }}' },
          inverted: true,
        });
        const owner = makeUser({
          roles: [makeRole('Admin', [deleteEveryHousehold])],
          householdMember: [
            { householdId: 'hh-A', role: makeRole('HouseholdMember', []) },
            { householdId: 'hh-B', role: null },
          ],
        });

        const ability = factory.createForApiKey(
          owner,
          makeApiKey([makeScope(deleteEveryHousehold), makeScope(denyOwnHousehold)]),
        );

        expect(ability.can(Action.delete, asEntity('Household', { id: 'hh-A' }))).toBe(false);
        expect(ability.can(Action.delete, asEntity('Household', { id: 'hh-B' }))).toBe(false);
        expect(ability.can(Action.delete, asEntity('Household', { id: 'hh-C' }))).toBe(true);
      });

      // Dropping a `cannot` would widen the key, so one that can't be built
      // takes the whole key down instead.
      it('a denial that renders in no context denies the whole key', () => {
        const denyOwnHousehold = makePermission({
          action: Action.delete,
          subject: 'Household',
          conditions: { id: '{{ householdId }}' },
          inverted: true,
        });
        const owner = makeUser({ roles: [makeRole('User', [readEveryGame])] });

        const ability = factory.createForApiKey(
          owner,
          makeApiKey([makeScope(readEveryGame), makeScope(denyOwnHousehold)]),
        );

        expect(ability.rules).toHaveLength(0);
        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
        expect(ability.can(Action.delete, 'Household')).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(denyOwnHousehold.id));
      });

      it("a denial whose conditions aren't an object denies the whole key", () => {
        const listShaped = makePermission({
          action: Action.read,
          subject: 'Game',
          conditions: ['Private'],
          inverted: true,
        });
        const owner = makeUser({ roles: [makeRole('User', [readEveryGame])] });

        const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readEveryGame), makeScope(listShaped)]));

        expect(ability.rules).toHaveLength(0);
        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
      });

      it('a denial wins over an allow on the same rows', () => {
        const denyEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {}, inverted: true });
        const owner = makeUser({ roles: [makeRole('User', [readEveryGame])] });

        // The denial is listed first; the factory still applies it last.
        const ability = factory.createForApiKey(
          owner,
          makeApiKey([makeScope(denyEveryGame), makeScope(readEveryGame)]),
        );

        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
        expect(permissionRules(ability).map(({ inverted }) => inverted ?? false)).toEqual([false, true]);
      });

      // The owner's own server-role rules render with `{ user, role }`, so a
      // denial naming `role` renders there too, for an owner with no household
      // or event, instead of denying the whole key.
      it("renders a denial that names role in the owner's server-role context (#266)", () => {
        const denyByRole = makePermission({
          action: Action.read,
          subject: 'Game',
          conditions: { audience: '{{ role }}' },
          inverted: true,
        });
        const owner = makeUser({ roles: [makeRole('User', [readEveryGame])] });

        const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readEveryGame), makeScope(denyByRole)]));

        expect(ability.can(Action.read, asEntity('Game', { audience: 'User' }))).toBe(false);
        expect(ability.can(Action.read, asEntity('Game', { audience: 'Admin' }))).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      });

      // A denial naming no context variable renders the same in every
      // context, and each copy would be another clause in every query.
      it('applies a denial that renders the same in every context once (#266)', () => {
        const denyEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {}, inverted: true });
        const owner = makeUser({
          roles: [makeRole('User', [readEveryGame])],
          householdMember: [{ householdId: 'hh-A', role: makeRole('HouseholdMember', []) }],
          eventsAttended: [
            { eventId: 'ev-1', role: makeRole('EventGuest', []) },
            { eventId: 'ev-2', role: makeRole('EventGuest', []) },
          ],
        });

        const ability = factory.createForApiKey(
          owner,
          makeApiKey([makeScope(readEveryGame), makeScope(denyEveryGame)]),
        );

        expect(permissionRules(ability).filter(({ inverted }) => inverted)).toHaveLength(1);
        expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(false);
      });
    });

    // An allow held through several roles renders the same wherever its
    // conditions name no context variable; one copy is enough.
    it('applies an allow that renders the same in every holding context once (#266)', () => {
      const readEveryGame = makePermission({ action: Action.read, subject: 'Game', conditions: {} });
      const owner = makeUser({
        roles: [makeRole('User', [readEveryGame])],
        eventsAttended: [
          { eventId: 'ev-1', role: makeRole('EventGuest', [readEveryGame]) },
          { eventId: 'ev-2', role: makeRole('EventGuest', [readEveryGame]) },
        ],
      });

      const ability = factory.createForApiKey(owner, makeApiKey([makeScope(readEveryGame)]));

      expect(permissionRules(ability)).toHaveLength(1);
      expect(ability.can(Action.read, asEntity('Game', publicGame))).toBe(true);
    });

    // A key's rule is held to its grant's field list, as a user's is, so a
    // check that names a field sees the slug's reach and not only the owner's.
    describe("a grant's field list", () => {
      const pluginReadOf = (fields: string[]) =>
        makePermission({ action: Action.read, subject: 'Plugin', conditions: {}, fields });
      const holding = (permission: Permission) => makeUser({ roles: [makeRole('Admin', [permission])] });

      it('holds an allow rule to the fields its grant names', () => {
        const readSome = pluginReadOf(['id', 'slug']);

        const ability = factory.createForApiKey(holding(readSome), makeApiKey([makeScope(readSome)]));

        expect(ability.can(Action.read, 'Plugin')).toBe(true);
        expect(ability.can(Action.read, 'Plugin', 'slug')).toBe(true);
        expect(ability.can(Action.read, 'Plugin', 'installedAt')).toBe(false);
      });

      it('keeps the pin beside the field list', () => {
        const readSlug = pluginReadOf(['slug']);

        const ability = factory.createForApiKey(holding(readSlug), makeApiKey([makeScope(readSlug, 'plugin-1')]));

        expect(permissionRules(ability)[0]).toMatchObject({ fields: ['slug'], conditions: { id: 'plugin-1' } });
        expect(ability.can(Action.read, asEntity('Plugin', { id: 'plugin-1' }), 'slug')).toBe(true);
        expect(ability.can(Action.read, asEntity('Plugin', { id: 'plugin-2' }), 'slug')).toBe(false);
      });

      it('reads an empty field list as every field', () => {
        const readAll = pluginReadOf([]);

        const ability = factory.createForApiKey(holding(readAll), makeApiKey([makeScope(readAll)]));

        expect(permissionRules(ability)[0].fields).toBeUndefined();
        expect(ability.can(Action.read, 'Plugin', 'installedAt')).toBe(true);
      });

      // CASL skips a field-bound denial on any check that names no field, and
      // almost none does, so bound to its fields the denial would stop denying.
      it('keeps a denial whole, whatever fields its grant names', () => {
        const updateHousehold = makePermission({ action: Action.update, subject: 'Household', conditions: {} });
        const denyName = makePermission({
          action: Action.update,
          subject: 'Household',
          conditions: {},
          fields: ['name'],
          inverted: true,
        });

        const ability = factory.createForApiKey(
          holding(updateHousehold),
          makeApiKey([makeScope(updateHousehold), makeScope(denyName)]),
        );

        expect(permissionRules(ability)[1].fields).toBeUndefined();
        expect(ability.can(Action.update, 'Household')).toBe(false);
      });
    });
  });

  describe('createForSystem', () => {
    it('grants manage on all subjects', () => {
      const ability = factory.createForSystem('cron:occurrence-cleanup');

      expect(ability.can(Action.manage, 'all')).toBe(true);
    });

    it('permits every action on every resource (manage:all expansion)', () => {
      const ability = factory.createForSystem('migration:backfill');

      expect(ability.can(Action.read, 'Household')).toBe(true);
      expect(ability.can(Action.create, 'Event')).toBe(true);
      expect(ability.can(Action.update, 'Game')).toBe(true);
      expect(ability.can(Action.delete, 'EventOccurrence')).toBe(true);
    });

    it('is unconditional — applies to any specific instance regardless of fields', () => {
      const ability = factory.createForSystem('scheduled:reminder');

      expect(ability.can(Action.update, subject('Event', { id: 'evt-anything' }))).toBe(true);
    });

    it('does not vary with the reason (reason is audit-only for now)', () => {
      const a = factory.createForSystem('reason-a');
      const b = factory.createForSystem('reason-b');

      expect(a.can(Action.delete, 'Household')).toBe(b.can(Action.delete, 'Household'));
    });
  });

  describe('createForUser', () => {
    it('builds an empty ability for a null user', () => {
      const ability = factory.createForUser(null);
      expect(ability.rules).toHaveLength(0);
    });

    describe('direct grants', () => {
      it('grants the action on the resourceType subject (type-level, no resourceId)', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
      });

      it('pins the grant to the named instance when a resourceId is set', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              resourceId: 'game-1',
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, asEntity('Game', { id: 'game-1' }))).toBe(true);
        expect(ability.can(Action.read, asEntity('Game', { id: 'game-2' }))).toBe(false);
      });

      it('merges rendered (user-context) conditions with the instance pin', () => {
        const user = makeUser({
          id: 'user-42',
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Household,
              resourceId: 'hh-1',
              permission: {
                action: Action.read,
                subject: 'Household',
                conditions: { members: { some: { userId: '{{ user.id }}' } } },
              },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(permissionRules(ability).at(-1)?.conditions).toEqual({
          members: { some: { userId: 'user-42' } },
          id: 'hh-1',
        });
      });

      it('honors field-level restrictions', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.EventAttendee,
              permission: { action: Action.update, subject: 'EventAttendee', fields: ['status', 'notes'] },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.update, 'EventAttendee', 'status')).toBe(true);
        expect(ability.can(Action.update, 'EventAttendee', 'location')).toBe(false);
      });
    });

    describe('direct denials (inverse)', () => {
      it('a role grant + an inverse UserPermission for the same subject → can() is false', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Household' })])],
          permissions: [
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Household,
              permission: { action: Action.read, subject: 'Household' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Household')).toBe(false);
      });

      it('a resourceId-scoped denial blocks only the named instance, not the type', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Household' })])],
          permissions: [
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Household,
              resourceId: 'hh-banned',
              permission: { action: Action.read, subject: 'Household' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, asEntity('Household', { id: 'hh-banned' }))).toBe(false);
        expect(ability.can(Action.read, asEntity('Household', { id: 'hh-other' }))).toBe(true);
      });
    });

    describe('inverted resolution (override vs. inherit)', () => {
      it('inherits the base permission polarity when the override is null (base denial)', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game' })])],
          permissions: [
            makeUserPermission({
              inverted: null,
              resourceType: ResourceType.Game,
              permission: { action: Action.read, subject: 'Game', inverted: true },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(false);
      });

      it('an explicit override of false flips a base denial into a grant', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              inverted: false,
              resourceType: ResourceType.Game,
              permission: { action: Action.read, subject: 'Game', inverted: true },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
      });

      it('an explicit override of true flips a base grant into a denial', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game' })])],
          permissions: [
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Game,
              permission: { action: Action.read, subject: 'Game', inverted: false },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(false);
      });
    });

    describe('expiry', () => {
      it('does not apply an expired inverse denial', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Household' })])],
          permissions: [
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Household,
              expiresAt: new Date(Date.now() - 60_000),
              permission: { action: Action.read, subject: 'Household' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Household')).toBe(true);
      });

      it('applies a not-yet-expired grant', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              expiresAt: new Date(Date.now() + 60_000),
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
      });

      it('treats a cache-deserialized (string) expiry like a Date', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              expiresAt: new Date(Date.now() + 60_000).toISOString() as unknown as Date,
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        expect(factory.createForUser(user).can(Action.read, 'Game')).toBe(true);
      });

      it('skips an already-passed string expiry', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game' })])],
          permissions: [
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Game,
              expiresAt: new Date(Date.now() - 60_000).toISOString() as unknown as Date,
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        expect(factory.createForUser(user).can(Action.read, 'Game')).toBe(true);
      });
    });

    describe("skips the 'all' wildcard subject", () => {
      it('does not apply a direct permission whose subject is the wildcard', () => {
        const user = makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              permission: { action: Action.manage, subject: 'all' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(permissionRules(ability)).toHaveLength(0);
        expect(ability.can(Action.manage, 'Game')).toBe(false);
      });
    });

    describe('precedence', () => {
      it('a direct grant overrides a role-level denial (UserPermission beats role)', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game', inverted: true })])],
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.Game,
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
      });

      it('a direct denial wins over a direct grant on the same target regardless of input order', () => {
        const user = makeUser({
          permissions: [
            // Denial listed first; the factory still applies denials last (deny-wins).
            makeUserPermission({
              inverted: true,
              resourceType: ResourceType.Game,
              resourceId: 'game-1',
              permission: { action: Action.read, subject: 'Game' },
            }),
            makeUserPermission({
              resourceType: ResourceType.Game,
              resourceId: 'game-1',
              permission: { action: Action.read, subject: 'Game' },
            }),
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, asEntity('Game', { id: 'game-1' }))).toBe(false);
      });
    });

    describe('regression — role/household/event behavior', () => {
      it('leaves role-derived rules unchanged when there are no UserPermission rows', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game' })])],
          permissions: [],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
        expect(permissionRules(ability)).toHaveLength(1);
      });

      it('preserves householdMember-derived rules', () => {
        const user = makeUser({
          householdMember: [
            {
              householdId: 'hh-9',
              role: makeRole('HouseholdMember', [
                makePermission({ action: Action.read, subject: 'Household', conditions: { id: '{{ householdId }}' } }),
              ]),
            },
          ],
        });

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, asEntity('Household', { id: 'hh-9' }))).toBe(true);
      });

      it('tolerates a graph cached before the permissions field existed', () => {
        const user = makeUser({
          roles: [makeRole('User', [makePermission({ action: Action.read, subject: 'Game' })])],
        });
        // Simulate a pre-deploy cached graph that lacks the new field.
        delete (user as Partial<UserWithRoles>).permissions;

        const ability = factory.createForUser(user);
        expect(ability.can(Action.read, 'Game')).toBe(true);
      });
    });
  });

  /**
   * Rendering + scoping guards for the household-member authorization rules
   * introduced/corrected in #155. These assert two distinct things:
   *
   * 1. Flat, single-model conditions (`read:household_member`) are checked with
   *    in-memory `can()` — reliable, because no relation traversal is involved.
   * 2. Relation-traversing conditions (`read:household_member:friends`, the
   *    corrected `manage:household_member`) are asserted STRUCTURALLY on the
   *    rendered rule. In-memory CASL checks against relation clauses silently
   *    pass/fail depending on whether the relation happens to be loaded, so an
   *    `expect(...can(...))` there would be a false signal; the real evaluation
   *    happens in Prisma via `accessibleBy`. What matters here is that the
   *    template renders and that the field paths are the ones Prisma will accept.
   */
  /**
   * Every string leaf in a rendered condition tree, for empty-value detection.
   * Shared by the #155 and #158 rule suites: Mustache renders an out-of-context
   * variable as an EMPTY STRING rather than leaving a `{{ … }}` marker, so a
   * marker scan cannot detect one — an empty leaf is the actual symptom.
   */
  function stringLeaves(value: unknown, acc: string[] = []): string[] {
    if (typeof value === 'string') {
      acc.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => stringLeaves(item, acc));
    } else if (value !== null && typeof value === 'object') {
      Object.values(value).forEach((item) => stringLeaves(item, acc));
    }

    return acc;
  }

  describe('render contexts (#234)', () => {
    // One permission templated on every variable a role pass could supply.
    // Which fields render non-empty is decided by the pass the role arrives
    // through, and `RENDER_CONTEXT_VARIABLES` in @bge/database is the catalog
    // guards' statement of exactly that. The literal expectations are the
    // independent truth about the factory; the final assertion in each case
    // pins the map to them, so a renamed or dropped context key fails here
    // before the guards go quietly wrong.
    const PROBE_FIELD_VARIABLES = { id: 'householdId', name: 'eventId', createdById: 'user.id', slug: 'role' } as const;
    type ProbeField = keyof typeof PROBE_FIELD_VARIABLES;

    // Every ROLE pass draws its permissions from a role-carrying collection
    // on `UserWithRoles`, so this literal — keyed by exactly those
    // collections, valued by the scope each renders — is what turns a new
    // role pass into a compile error: a new collection is a missing key here
    // until the map gains a scope for it and a case below renders through it.
    // Direct user permissions (`permissions`) carry no role and render
    // `{ user }` alone; they are outside the map by design, and outside this
    // pin for the same reason.
    type RoleCarrying = {
      [K in keyof UserWithRoles]: UserWithRoles[K] extends readonly { role: unknown }[] ? K : never;
    }[keyof UserWithRoles];
    const passes: Readonly<Record<RoleCarrying, RoleScope>> = {
      roles: 'global',
      householdMember: 'household',
      eventsAttended: 'event',
    };

    // `user` in every pass is the permission graph, not the User row, so the
    // user variables the map may declare are the graph's own scalar keys —
    // today only `id`. This literal, keyed by exactly the non-collection keys
    // of `UserWithRoles`, is a compile error the day the graph loads another
    // scalar, and the first case below holds the map to it: a `{{ user.email }}`
    // the graph does not load renders `''` in every pass and must stay unknown
    // to the guards, however real the column is.
    type UserScalar = {
      [K in keyof UserWithRoles]: UserWithRoles[K] extends readonly unknown[] ? never : K;
    }[keyof UserWithRoles];
    const userVariables: { readonly [K in UserScalar]: `user.${K}` } = { id: 'user.id' };

    const probe = () =>
      makePermission({
        subject: 'Event',
        conditions: {
          id: '{{ householdId }}',
          name: '{{ eventId }}',
          createdById: '{{ user.id }}',
          slug: '{{ role }}',
        },
      });

    const renderedThrough = (scope: RoleScope, user: UserWithRoles) => {
      const conditions = permissionRules(factory.createForUser(user)).at(-1)?.conditions as Record<ProbeField, string>;
      const rendered = (Object.keys(PROBE_FIELD_VARIABLES) as ProbeField[])
        .filter((field) => conditions[field] !== '')
        .map((field) => PROBE_FIELD_VARIABLES[field])
        .sort();
      const declared = Object.values(PROBE_FIELD_VARIABLES)
        .filter((variable) => RENDER_CONTEXT_VARIABLES[scope].includes(variable))
        .sort();

      return { conditions, rendered, declared };
    };

    it('declares exactly the user fields the permission graph loads, in every pass', () => {
      for (const scope of Object.keys(RENDER_CONTEXT_VARIABLES) as RoleScope[]) {
        const declared = RENDER_CONTEXT_VARIABLES[scope].filter((variable) => variable.startsWith('user.'));

        expect(declared).toEqual(Object.values(userVariables));
      }
    });

    it('renders a global role with user and role only', () => {
      const user = makeUser({ id: 'user-1', roles: [makeRole('Moderator', [probe()])] });
      const { conditions, rendered, declared } = renderedThrough(passes.roles, user);

      expect(conditions).toEqual({ id: '', name: '', createdById: 'user-1', slug: 'Moderator' });
      expect(declared).toEqual(rendered);
    });

    it('renders a household role with householdId added', () => {
      const user = makeUser({
        id: 'user-1',
        householdMember: [{ householdId: 'hh-1', role: makeRole('HouseholdMember', [probe()]) }],
      });
      const { conditions, rendered, declared } = renderedThrough(passes.householdMember, user);

      expect(conditions).toEqual({ id: 'hh-1', name: '', createdById: 'user-1', slug: 'HouseholdMember' });
      expect(declared).toEqual(rendered);
    });

    it('renders an event role with eventId added', () => {
      const user = makeUser({
        id: 'user-1',
        eventsAttended: [{ eventId: 'ev-1', role: makeRole('EventGuest', [probe()]) }],
      });
      const { conditions, rendered, declared } = renderedThrough(passes.eventsAttended, user);

      expect(conditions).toEqual({ id: '', name: 'ev-1', createdById: 'user-1', slug: 'EventGuest' });
      expect(declared).toEqual(rendered);
    });
  });

  describe('household member rules (#155)', () => {
    // The fixtures are the REAL catalog entries, so a change to a seeded
    // condition is a change to what these specs render (#233 closed the
    // drift gap the hand-kept mirror left open). The expectations below stay
    // literal on purpose: they are the independent statement of what the
    // catalog must say.
    const readHouseholdMember = () => catalogPermission('read:household_member');
    const readHouseholdMemberFriends = () => catalogPermission('read:household_member:friends');
    const manageHouseholdMember = () => catalogPermission('manage:household_member');

    /** A user whose only authority comes from household memberships. */
    const memberOf = (roleName: string, householdIds: string[], permissions = [readHouseholdMember()]) =>
      makeUser({
        id: 'user-1',
        householdMember: householdIds.map((householdId) => ({
          householdId,
          role: makeRole(roleName, permissions),
        })),
      });

    describe('read:household_member — membership scoping', () => {
      it('renders {{ householdId }} from the membership context, not the user context', () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        expect(permissionRules(ability).at(-1)?.conditions).toEqual({ householdId: 'hh-1' });
      });

      it('permits reading a member row of a household the actor belongs to', () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        expect(ability.can(Action.read, asEntity('HouseholdMember', { id: 'm-1', householdId: 'hh-1' }))).toBe(true);
      });

      it("denies reading another household's member rows (the #155 acceptance criterion)", () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        expect(ability.can(Action.read, asEntity('HouseholdMember', { id: 'm-9', householdId: 'hh-2' }))).toBe(false);
      });

      it('denies every member row for a user with no household memberships', () => {
        const ability = factory.createForUser(makeUser({ id: 'stranger' }));

        expect(ability.can(Action.read, asEntity('HouseholdMember', { id: 'm-1', householdId: 'hh-1' }))).toBe(false);
      });

      it("detects a subject()-TAGGED plain object by its tag — the #322 edge instance checks' shape", () => {
        // A plain object's constructor is `Object`, which matches no rule:
        // without tag-aware detection this check would silently deny for
        // members and non-members alike, which is exactly the wrong kind of
        // safe. The tag routes it to the same conditioned rules the
        // class-instance checks above evaluate.
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        expect(
          ability.can(Action.read, subject('HouseholdMember', { householdId: 'hh-1' }) as unknown as Subjects),
        ).toBe(true);
        expect(
          ability.can(Action.read, subject('HouseholdMember', { householdId: 'hh-2' }) as unknown as Subjects),
        ).toBe(false);
        // Untagged plain objects keep their previous meaning (constructor
        // detection → `Object`, no rule, denied) rather than throwing.
        expect(ability.can(Action.read, { householdId: 'hh-1' } as unknown as Subjects)).toBe(false);
      });

      it('keeps the pre-tag-aware failure mode for degenerate subjects — CASL’s typed refusal, never a TypeError', () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        // CASL's own detectSubjectType dereferences `constructor` unguarded,
        // so routing a null-prototype object (prototype-stripped parser
        // output) through it would die with "Cannot read properties of
        // undefined". The guard falls back to the original passthrough,
        // which CASL's rule index refuses with ITS typed error — exactly
        // what the constructor-name detector produced before this change.
        const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { householdId: 'hh-1' });
        expect(() => ability.can(Action.read, nullProto as unknown as Subjects)).toThrow(/subject types/);

        // Same story for an own `constructor: null` — CASL would die reading
        // `null.modelName`, so the guard must treat null and undefined alike.
        const shadowedCtor = { constructor: null, householdId: 'hh-1' };
        expect(() => ability.can(Action.read, shadowedCtor as unknown as Subjects)).toThrow(/subject types/);
      });

      it('emits one independently-scoped rule per membership (multi-household actor)', () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1', 'hh-2']));

        expect(permissionRules(ability)).toHaveLength(2);
        expect(ability.can(Action.read, asEntity('HouseholdMember', { householdId: 'hh-1' }))).toBe(true);
        expect(ability.can(Action.read, asEntity('HouseholdMember', { householdId: 'hh-2' }))).toBe(true);
        expect(ability.can(Action.read, asEntity('HouseholdMember', { householdId: 'hh-3' }))).toBe(false);
      });

      it.each(['HouseholdOwner', 'HouseholdAdmin', 'HouseholdMember', 'HouseholdGuest'])(
        'scopes identically regardless of which household role carries the grant (%s)',
        (roleName) => {
          const ability = factory.createForUser(memberOf(roleName, ['hh-1']));

          expect(ability.can(Action.read, asEntity('HouseholdMember', { householdId: 'hh-1' }))).toBe(true);
          expect(ability.can(Action.read, asEntity('HouseholdMember', { householdId: 'hh-2' }))).toBe(false);
        },
      );

      it('does not leak the grant onto a different subject type', () => {
        const ability = factory.createForUser(memberOf('HouseholdMember', ['hh-1']));

        expect(ability.can(Action.read, asEntity('Household', { id: 'hh-1' }))).toBe(false);
      });
    });

    describe('read:household_member:friends — relation-scoped rendering', () => {
      it('renders the acting user id into both friendship directions', () => {
        // Assigned to the base User role, so it renders against the user-only
        // context — there is no membership to supply {{ householdId }}.
        const user = makeUser({ id: 'user-42', roles: [makeRole('User', [readHouseholdMemberFriends()])] });

        const ability = factory.createForUser(user);

        expect(permissionRules(ability).at(-1)?.conditions).toEqual({
          household: {
            is: {
              reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
              members: {
                some: {
                  user: {
                    is: {
                      OR: [
                        { friendshipsRequested: { some: { addresseeId: 'user-42', status: 'Accepted' } } },
                        { friendshipsReceived: { some: { requesterId: 'user-42', status: 'Accepted' } } },
                      ],
                    },
                  },
                },
              },
            },
          },
        });
      });

      it('traverses to the household through the `household` relation, never a top-level field', () => {
        const user = makeUser({ id: 'user-42', roles: [makeRole('User', [readHouseholdMemberFriends()])] });

        const conditions = permissionRules(factory.createForUser(user)).at(-1)?.conditions;

        // HouseholdMember has no `reach`/`members` of its own — those live
        // on Household. A regression to the flat shape would make Prisma throw.
        expect(conditions).toHaveProperty('household');
        expect(conditions).not.toHaveProperty('reach');
        expect(conditions).not.toHaveProperty('members');
      });

      it('renders every template variable to a non-empty value', () => {
        const user = makeUser({ id: 'user-42', roles: [makeRole('User', [readHouseholdMemberFriends()])] });

        const conditions = permissionRules(factory.createForUser(user)).at(-1)?.conditions;

        // Mustache resolves an unknown variable to an EMPTY STRING rather than
        // leaving a `{{ … }}` marker behind, so scanning for markers cannot
        // detect an out-of-context variable. An empty string leaf is the actual
        // symptom: a rule referencing `{{ householdId }}` from a base-role
        // (user-only) context degrades silently into a match-nothing clause.
        // Fail-loud rendering is tracked in #234.
        expect(stringLeaves(conditions)).not.toContain('');
      });
    });

    describe('manage:household_member — corrected relation path', () => {
      it('scopes the role check through `household.members`, not a top-level `members` field', () => {
        const user = memberOf('HouseholdOwner', ['hh-1'], [manageHouseholdMember()]);

        const conditions = permissionRules(factory.createForUser(user)).at(-1)?.conditions;

        expect(conditions).toEqual({
          householdId: 'hh-1',
          household: {
            is: {
              members: {
                // A household owner's alone: a household admin holds its own
                // copy, which stops at the member role (#168).
                some: { userId: 'user-1', role: { is: { role: { is: { name: 'HouseholdOwner' } } } } },
              },
            },
          },
        });
        // Guards the defect fixed in #155: `members` is not a HouseholdMember field.
        expect(conditions).not.toHaveProperty('members');
      });

      it('pins management authority to the granting household only', () => {
        const user = memberOf('HouseholdOwner', ['hh-1'], [manageHouseholdMember()]);

        const conditions = permissionRules(factory.createForUser(user)).at(-1)?.conditions;

        expect(conditions).toMatchObject({ householdId: 'hh-1' });
      });
    });
  });

  // The profile route (#819) and user search both read through this rule. The
  // friendship test sits behind the ban test, so a banned user's profile is
  // left out (#840).
  describe('read:user:profile:friends — relation-scoped rendering', () => {
    it("renders the acting user id into both friendship directions of the profile's owner, behind the owner's ban test", () => {
      const user = makeUser({
        id: 'user-42',
        roles: [makeRole('User', [catalogPermission('read:user:profile:friends')])],
      });

      const ability = factory.createForUser(user);

      expect(permissionRules(ability).at(-1)?.conditions).toEqual({
        reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
        user: {
          is: {
            AND: [
              { banned: false },
              {
                OR: [
                  { friendshipsRequested: { some: { addresseeId: 'user-42', status: 'Accepted' } } },
                  { friendshipsReceived: { some: { requesterId: 'user-42', status: 'Accepted' } } },
                ],
              },
            ],
          },
        },
      });
    });
  });

  // The second step nests the first, and the block veto sits beside them, so
  // the acting user's id is rendered into six clauses (#496).
  describe('read:game:friends-of-friends — relation-scoped rendering', () => {
    const friendOfFriendReader = () =>
      makeUser({ id: 'user-42', roles: [makeRole('User', [catalogPermission('read:game:friends-of-friends')])] });

    it("renders the acting user id into every friendship clause and both block clauses of the game's creator", () => {
      const acceptedFriendOfUser42 = {
        OR: [
          { friendshipsRequested: { some: { addresseeId: 'user-42', status: 'Accepted' } } },
          { friendshipsReceived: { some: { requesterId: 'user-42', status: 'Accepted' } } },
        ],
      };

      expect(permissionRules(factory.createForUser(friendOfFriendReader())).at(-1)?.conditions).toEqual({
        deletedAt: null,
        AND: [
          { reach: 'FriendsOfFriends' },
          {
            createdBy: {
              is: {
                OR: [
                  { friendshipsRequested: { some: { status: 'Accepted', addressee: { is: acceptedFriendOfUser42 } } } },
                  { friendshipsReceived: { some: { status: 'Accepted', requester: { is: acceptedFriendOfUser42 } } } },
                ],
                NOT: {
                  OR: [
                    { friendshipsRequested: { some: { addresseeId: 'user-42', status: 'Blocked' } } },
                    { friendshipsReceived: { some: { requesterId: 'user-42', status: 'Blocked' } } },
                  ],
                },
              },
            },
          },
        ],
      });
    });

    it('renders every template variable to a non-empty value', () => {
      const conditions = permissionRules(factory.createForUser(friendOfFriendReader())).at(-1)?.conditions;

      // An out-of-context variable renders as an empty string, as the
      // household member rule's test explains.
      expect(stringLeaves(conditions)).not.toContain('');
    });

    // The in-memory matcher throws on the relation shorthand, so these prove it
    // reads the operator form, and that it applies the veto. A blocked row's
    // requester is the user who placed the block (#496).
    const sharedFriend = {
      friendshipsRequested: [{ addresseeId: 'user-42', status: 'Accepted' }],
      friendshipsReceived: [],
    };
    const throughSharedFriend = { status: 'Accepted', addressee: sharedFriend };

    it.each([
      ['no friendship at all', { friendshipsRequested: [], friendshipsReceived: [] }, false],
      [
        'a friend shared with the reader',
        { friendshipsRequested: [throughSharedFriend], friendshipsReceived: [] },
        true,
      ],
      [
        'a friend shared with a reader they have blocked',
        {
          friendshipsRequested: [throughSharedFriend, { addresseeId: 'user-42', status: 'Blocked' }],
          friendshipsReceived: [],
        },
        false,
      ],
      [
        'a friend shared with a reader who has blocked them',
        {
          friendshipsRequested: [throughSharedFriend],
          friendshipsReceived: [{ requesterId: 'user-42', status: 'Blocked' }],
        },
        false,
      ],
    ])('checks a game whose creator has %s in memory without throwing', (_case, createdBy, expected) => {
      const ability = factory.createForUser(friendOfFriendReader());

      expect(
        ability.can(Action.read, asEntity('Game', { deletedAt: null, reach: 'FriendsOfFriends', createdBy })),
      ).toBe(expected);
    });
  });

  // One lookup on the creator's extended network rows, with the block veto beside it,
  // so the acting user's id is rendered into three clauses (#497).
  describe('read:game:extended-network — relation-scoped rendering', () => {
    const extendedNetworkReader = () =>
      makeUser({ id: 'user-42', roles: [makeRole('User', [catalogPermission('read:game:extended-network')])] });

    it("renders the acting user id into the creator's extended network lookup and both block clauses", () => {
      expect(permissionRules(factory.createForUser(extendedNetworkReader())).at(-1)?.conditions).toEqual({
        deletedAt: null,
        AND: [
          { reach: 'ExtendedNetwork' },
          {
            createdBy: {
              is: {
                extendedNetwork: { some: { otherUserId: 'user-42', steps: { lte: 3 } } },
                NOT: {
                  OR: [
                    { friendshipsRequested: { some: { addresseeId: 'user-42', status: 'Blocked' } } },
                    { friendshipsReceived: { some: { requesterId: 'user-42', status: 'Blocked' } } },
                  ],
                },
              },
            },
          },
        ],
      });
    });

    it('renders every template variable to a non-empty value', () => {
      const conditions = permissionRules(factory.createForUser(extendedNetworkReader())).at(-1)?.conditions;

      // An out-of-context variable renders as an empty string, as the test
      // under 'household member rules (#155)' explains.
      expect(stringLeaves(conditions)).not.toContain('');
    });

    // The in-memory matcher throws on the relation shorthand, so these prove it
    // reads the operator form, compares the steps, and applies the veto, which
    // the extended network rows know nothing of. A blocked row's requester is the user
    // who placed the block.
    const noFriendships = { friendshipsRequested: [], friendshipsReceived: [] };
    const readerThreeStepsAway = [{ otherUserId: 'user-42', steps: 3 }];

    it.each([
      ['no extended network rows', { extendedNetwork: [], ...noFriendships }, false],
      ['the reader three steps away', { extendedNetwork: readerThreeStepsAway, ...noFriendships }, true],
      [
        'someone else three steps away',
        { extendedNetwork: [{ otherUserId: 'user-7', steps: 3 }], ...noFriendships },
        false,
      ],
      [
        'the reader three steps away, whom they have blocked',
        {
          extendedNetwork: readerThreeStepsAway,
          friendshipsRequested: [{ addresseeId: 'user-42', status: 'Blocked' }],
          friendshipsReceived: [],
        },
        false,
      ],
      [
        'the reader three steps away, who has blocked them',
        {
          extendedNetwork: readerThreeStepsAway,
          friendshipsRequested: [],
          friendshipsReceived: [{ requesterId: 'user-42', status: 'Blocked' }],
        },
        false,
      ],
    ])('checks a game whose creator has %s in memory without throwing', (_case, createdBy, expected) => {
      const ability = factory.createForUser(extendedNetworkReader());

      expect(ability.can(Action.read, asEntity('Game', { deletedAt: null, reach: 'ExtendedNetwork', createdBy }))).toBe(
        expected,
      );
    });
  });

  describe('scoped event grants (#432, #436)', () => {
    // Real catalog entries again. An event role renders through the event
    // pass and binds on `{{ eventId }}`; a household role renders through the
    // household pass and must bind on `{{ householdId }}`. Before #432 the
    // event-bound entries below carried no conditions, so every holder read
    // the whole install; before #436 the household roles held the event-bound
    // entries and could never match a row.
    const householdMemberOf = (householdId: string, roleName: string, slugs: PermissionSlug[]) =>
      makeUser({
        id: 'user-1',
        householdMember: [{ householdId, role: makeRole(roleName, slugs.map(catalogPermission)) }],
      });
    const eventGuestAt = (eventId: string, slugs: PermissionSlug[]) =>
      makeUser({
        id: 'user-1',
        eventsAttended: [{ eventId, role: makeRole('EventGuest', slugs.map(catalogPermission)) }],
      });

    it("bounds a household member's occurrence reads to the household's events — a clause, not {} (#432)", () => {
      // The whole shipped HouseholdMember role, composed: the ceiling is what
      // every grant the role carries unions to, not what one entry says.
      const ability = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdMember', [...ROLE_PERMISSION_CATALOG[SystemRole.HouseholdMember]]),
      );

      expect(accessibleBy(ability, Action.read).ofType('EventOccurrence')).toEqual({
        OR: [{ event: { is: { householdId: 'hh-1' } } }],
      });
      expect(
        ability.can(Action.read, asEntity('EventOccurrence', { eventId: 'ev-1', event: { householdId: 'hh-1' } })),
      ).toBe(true);
      expect(
        ability.can(Action.read, asEntity('EventOccurrence', { eventId: 'ev-2', event: { householdId: 'hh-2' } })),
      ).toBe(false);
      expect(
        ability.can(Action.read, asEntity('EventOccurrence', { eventId: 'ev-3', event: { householdId: null } })),
      ).toBe(false);
    });

    it("bounds an event guest's occurrence reads to the event attended", () => {
      const ability = factory.createForUser(eventGuestAt('ev-1', ['read:event_occurrence']));

      expect(accessibleBy(ability, Action.read).ofType('EventOccurrence')).toEqual({ OR: [{ eventId: 'ev-1' }] });
      expect(ability.can(Action.read, asEntity('EventOccurrence', { eventId: 'ev-1' }))).toBe(true);
      expect(ability.can(Action.read, asEntity('EventOccurrence', { eventId: 'ev-2' }))).toBe(false);
    });

    it("lets a household owner update the household's own events and no other (#436)", () => {
      const ability = factory.createForUser(householdMemberOf('hh-1', 'HouseholdOwner', ['update:event:household']));

      expect(ability.can(Action.update, asEntity('Event', { id: 'ev-1', householdId: 'hh-1' }))).toBe(true);
      expect(ability.can(Action.update, asEntity('Event', { id: 'ev-2', householdId: 'hh-2' }))).toBe(false);
      expect(ability.can(Action.update, asEntity('Event', { id: 'ev-3', householdId: null }))).toBe(false);
    });

    // The cancel and archive grants bind to the column each pair writes, and
    // the edit grants leave those columns out, so a route that names the
    // column tells a host from an organizer, who can still edit the event.
    it('lets a host cancel and archive, and an organizer still edit but do neither (#795)', () => {
      const attendingAs = (roleName: string, slugs: PermissionSlug[]) =>
        factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [{ eventId: 'ev-1', role: makeRole(roleName, slugs.map(catalogPermission)) }],
          }),
        );
      const host = attendingAs('EventHost', ['update:event', 'update:event:cancel', 'update:event:archive']);
      const organizer = attendingAs('EventOrganizer', ['update:event']);

      expect(host.can(Action.update, 'Event', 'cancelledAt')).toBe(true);
      expect(host.can(Action.update, 'Event', 'archivedAt')).toBe(true);
      expect(organizer.can(Action.update, 'Event')).toBe(true);
      expect(organizer.can(Action.update, 'Event', 'cancelledAt')).toBe(false);
      expect(organizer.can(Action.update, 'Event', 'archivedAt')).toBe(false);
    });

    // Each status change is bound to its own timestamp column, and the edit
    // permissions leave those columns out, so a route that names the column
    // tells an event host from an event moderator from an event organizer
    // (#979).
    it('lets an event host confirm, decline and cancel a date, an event moderator only cancel, and an event organizer none, while each still edits it (#979)', () => {
      const attendingAs = (roleName: string, slugs: PermissionSlug[]) =>
        factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [{ eventId: 'ev-1', role: makeRole(roleName, slugs.map(catalogPermission)) }],
          }),
        );
      // Each role's date grants as the catalog gives them, the open included
      // (#1747), so the open is shown to pass none of the status changes.
      const host = attendingAs('EventHost', [
        'update:event_occurrence',
        'update:event_occurrence:confirm',
        'update:event_occurrence:decline',
        'update:event_occurrence:cancel',
        'update:event_occurrence:open',
      ]);
      const moderator = attendingAs('EventModerator', ['update:event_occurrence', 'update:event_occurrence:cancel']);
      const organizer = attendingAs('EventOrganizer', ['update:event_occurrence', 'update:event_occurrence:open']);

      expect(host.can(Action.update, 'EventOccurrence', 'confirmedAt')).toBe(true);
      expect(host.can(Action.update, 'EventOccurrence', 'declinedAt')).toBe(true);
      expect(host.can(Action.update, 'EventOccurrence', 'cancelledAt')).toBe(true);
      expect(moderator.can(Action.update, 'EventOccurrence', 'cancelledAt')).toBe(true);
      expect(moderator.can(Action.update, 'EventOccurrence', 'confirmedAt')).toBe(false);
      expect(moderator.can(Action.update, 'EventOccurrence', 'declinedAt')).toBe(false);
      expect(organizer.can(Action.update, 'EventOccurrence', 'confirmedAt')).toBe(false);
      expect(organizer.can(Action.update, 'EventOccurrence', 'declinedAt')).toBe(false);
      expect(organizer.can(Action.update, 'EventOccurrence', 'cancelledAt')).toBe(false);
      expect(organizer.can(Action.update, 'EventOccurrence', 'label')).toBe(true);
      expect(organizer.can(Action.update, 'EventOccurrence')).toBe(true);
    });

    // The open is bound to the six live columns, and no edit or status grant
    // lists any of them, so an event moderator, who edits and cancels a date,
    // can't open, end or reopen it, and the open alone edits and cancels
    // nothing (#1747).
    it('lets an event host and organizer open, end and reopen a date, and keeps an event moderator from it (#1747)', () => {
      const attendingAs = (roleName: string, slugs: PermissionSlug[]) =>
        factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [{ eventId: 'ev-1', role: makeRole(roleName, slugs.map(catalogPermission)) }],
          }),
        );
      const host = attendingAs('EventHost', [
        'update:event_occurrence',
        'update:event_occurrence:confirm',
        'update:event_occurrence:decline',
        'update:event_occurrence:cancel',
        'update:event_occurrence:open',
      ]);
      const organizer = attendingAs('EventOrganizer', ['update:event_occurrence', 'update:event_occurrence:open']);
      const moderator = attendingAs('EventModerator', ['update:event_occurrence', 'update:event_occurrence:cancel']);
      const openOnly = attendingAs('EventHost', ['update:event_occurrence:open']);
      const liveColumns = ['openedAt', 'endedAt', 'reopenedAt'] as const;

      for (const column of liveColumns) {
        expect(host.can(Action.update, 'EventOccurrence', column)).toBe(true);
        expect(organizer.can(Action.update, 'EventOccurrence', column)).toBe(true);
        expect(moderator.can(Action.update, 'EventOccurrence', column)).toBe(false);
        expect(openOnly.can(Action.update, asEntity('EventOccurrence', { eventId: 'ev-1' }), column)).toBe(true);
        expect(openOnly.can(Action.update, asEntity('EventOccurrence', { eventId: 'ev-2' }), column)).toBe(false);
      }

      // Control: the moderator's grants still edit and cancel the date.
      expect(moderator.can(Action.update, 'EventOccurrence', 'label')).toBe(true);
      expect(moderator.can(Action.update, 'EventOccurrence', 'cancelledAt')).toBe(true);
      expect(openOnly.can(Action.update, 'EventOccurrence', 'label')).toBe(false);
      expect(openOnly.can(Action.update, 'EventOccurrence', 'status')).toBe(false);
      expect(openOnly.can(Action.update, 'EventOccurrence', 'cancelledAt')).toBe(false);
    });

    // There is no household variant, so a household owner's date grants pass
    // none of it (#1746, #1747).
    it("keeps a household owner's date grants from opening a date of the household's events (#1747)", () => {
      const householdDate = asEntity('EventOccurrence', { eventId: 'ev-1', event: { householdId: 'hh-1' } });
      const ability = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', [
          'update:event_occurrence:household',
          'update:event_occurrence:confirm:household',
          'update:event_occurrence:decline:household',
          'update:event_occurrence:cancel:household',
        ]),
      );

      expect(ability.can(Action.update, householdDate, 'openedAt')).toBe(false);
      expect(ability.can(Action.update, householdDate, 'endedAt')).toBe(false);
      expect(ability.can(Action.update, householdDate, 'reopenedAt')).toBe(false);
      // Control: the same grants cancel the date.
      expect(ability.can(Action.update, householdDate, 'cancelledAt')).toBe(true);
    });

    it("lets a household owner confirm a date on the household's events only (#979)", () => {
      const ability = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', [
          'update:event_occurrence:household',
          'update:event_occurrence:confirm:household',
        ]),
      );

      expect(
        ability.can(
          Action.update,
          asEntity('EventOccurrence', { eventId: 'ev-1', event: { householdId: 'hh-1' } }),
          'confirmedAt',
        ),
      ).toBe(true);
      expect(
        ability.can(
          Action.update,
          asEntity('EventOccurrence', { eventId: 'ev-2', event: { householdId: 'hh-2' } }),
          'confirmedAt',
        ),
      ).toBe(false);
    });

    // The household variants carry the same `fields` as the event's own, so a
    // household owner's edit permission doesn't pass a status change either
    // (#979).
    it("keeps a household owner's date edit from passing a status change, and binds each status variant to its column (#979)", () => {
      const householdDate = asEntity('EventOccurrence', { eventId: 'ev-1', event: { householdId: 'hh-1' } });
      const editOnly = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', ['update:event_occurrence:household']),
      );
      const editAndCancel = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', [
          'update:event_occurrence:household',
          'update:event_occurrence:cancel:household',
        ]),
      );

      expect(editOnly.can(Action.update, householdDate, 'confirmedAt')).toBe(false);
      expect(editOnly.can(Action.update, householdDate, 'declinedAt')).toBe(false);
      expect(editOnly.can(Action.update, householdDate, 'cancelledAt')).toBe(false);
      expect(editOnly.can(Action.update, householdDate, 'label')).toBe(true);
      expect(editAndCancel.can(Action.update, householdDate, 'cancelledAt')).toBe(true);
      expect(editAndCancel.can(Action.update, householdDate, 'confirmedAt')).toBe(false);
    });

    it("lets a household owner cancel the household's events, but not archive them (#795)", () => {
      const ability = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', ['update:event:household', 'update:event:cancel:household']),
      );

      expect(ability.can(Action.update, 'Event', 'cancelledAt')).toBe(true);
      expect(ability.can(Action.update, 'Event', 'archivedAt')).toBe(false);
      expect(ability.can(Action.update, asEntity('Event', { id: 'ev-1', householdId: 'hh-1' }), 'cancelledAt')).toBe(
        true,
      );
      expect(ability.can(Action.update, asEntity('Event', { id: 'ev-2', householdId: 'hh-2' }), 'cancelledAt')).toBe(
        false,
      );
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "lets a %s read the household's own events without attending them (#436)",
      (roleName) => {
        // The whole composed role. Neither held any Event read before, so an
        // owner could update a household event and manage its attendees but
        // never read the row itself.
        const ability = factory.createForUser(
          householdMemberOf('hh-1', roleName, [...ROLE_PERMISSION_CATALOG[roleName]]),
        );

        expect(accessibleBy(ability, Action.read).ofType('Event')).toEqual({ OR: [{ householdId: 'hh-1' }] });
        expect(ability.can(Action.read, asEntity('Event', { id: 'ev-1', householdId: 'hh-1' }))).toBe(true);
        expect(ability.can(Action.read, asEntity('Event', { id: 'ev-2', householdId: 'hh-2' }))).toBe(false);
        expect(ability.can(Action.read, asEntity('Event', { id: 'ev-3', householdId: null }))).toBe(false);
      },
    );

    it.each([SystemRole.EventParticipant, SystemRole.EventHost])(
      "limits a %s's own game-list writes to the event that granted the role (#432)",
      (roleName) => {
        // The whole composed role, rendered through one attendance. The
        // own-list pair used to name only the user, so a role held in one
        // event passed the game-list create check for the actor's own
        // attendee row in any other event; the manage grant already named
        // its event.
        const ability = factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [
              {
                eventId: 'ev-1',
                role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
              },
            ],
          }),
        );
        const ownEntry = (eventId: string) =>
          asEntity('EventAttendeeGameList', {
            attendeeId: 'a-1',
            attendee: { id: 'a-1', userId: 'user-1', eventId, event: { householdId: null } },
          });

        expect(ability.can(Action.create, ownEntry('ev-1'))).toBe(true);
        expect(ability.can(Action.delete, ownEntry('ev-1'))).toBe(true);
        expect(ability.can(Action.create, ownEntry('ev-2'))).toBe(false);
        expect(ability.can(Action.delete, ownEntry('ev-2'))).toBe(false);
      },
    );

    describe('checking in to a date (#1748)', () => {
      // The whole composed role, rendered through one attendance in ev-1. The
      // subject is the one the check-in path builds: the date and the attendee
      // being checked in, with each one's event.
      const attendingAs = (roleName: SystemRole) =>
        factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [
              {
                eventId: 'ev-1',
                role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
              },
            ],
          }),
        );
      const checkIn = (userId: string | null, eventId: string, occurrenceEventId = eventId) =>
        subject(ResourceType.EventCheckIn, {
          occurrenceId: 'occ-1',
          attendeeId: 'att-1',
          attendee: { userId, eventId },
          occurrence: { eventId: occurrenceEventId },
        });

      // Bound to the actor's own attendee row in the event the role was
      // rendered for, so a participant checks in nobody else, and their role
      // in one event checks them in to no date of another (#432, #458).
      it('lets a participant check themselves in to a date of the event they attend, and nobody else', () => {
        const ability = attendingAs(SystemRole.EventParticipant);

        expect(ability.can(Action.create, checkIn('user-1', 'ev-1'))).toBe(true);
        expect(ability.can(Action.create, checkIn('user-2', 'ev-1'))).toBe(false);
        expect(ability.can(Action.create, checkIn(null, 'ev-1'))).toBe(false);
        expect(ability.can(Action.create, checkIn('user-1', 'ev-2'))).toBe(false);
        expect(ability.can(Action.delete, checkIn('user-1', 'ev-1'))).toBe(false);
      });

      // The self grant binds the date as well as the attendee row, so the rule
      // itself refuses the actor's row in one event checking in to a date of
      // another, not only the check-in path's lookup (#1748).
      it("refuses a participant's own attendee row checking in to a date of another event", () => {
        const ability = attendingAs(SystemRole.EventParticipant);

        expect(ability.can(Action.create, checkIn('user-1', 'ev-1', 'ev-1'))).toBe(true);
        expect(ability.can(Action.create, checkIn('user-1', 'ev-1', 'ev-2'))).toBe(false);
      });

      // The host checks in anyone on the list, a guest without an account
      // included, and undoes any check-in, on a date of their own event only.
      it('lets a host check in and undo anyone on a date of their event, and nobody on another', () => {
        const ability = attendingAs(SystemRole.EventHost);

        expect(ability.can(Action.create, checkIn('user-2', 'ev-1'))).toBe(true);
        expect(ability.can(Action.create, checkIn(null, 'ev-1'))).toBe(true);
        expect(ability.can(Action.delete, checkIn('user-2', 'ev-1'))).toBe(true);
        expect(ability.can(Action.create, checkIn('user-2', 'ev-2'))).toBe(false);
        expect(ability.can(Action.delete, checkIn('user-2', 'ev-2'))).toBe(false);
      });
    });

    it('answers a create for an occurrence of the attended event, and refuses one for another event', () => {
      // What the occurrence create path asks, with the subject it builds from
      // the path parameter and the parent event row.
      const ability = factory.createForUser(eventGuestAt('ev-1', ['create:event_occurrence']));

      expect(ability.can(Action.create, ResourceType.EventOccurrence)).toBe(true);
      expect(
        ability.can(
          Action.create,
          subject(ResourceType.EventOccurrence, { eventId: 'ev-1', event: { householdId: null } }),
        ),
      ).toBe(true);
      expect(
        ability.can(
          Action.create,
          subject(ResourceType.EventOccurrence, { eventId: 'ev-2', event: { householdId: null } }),
        ),
      ).toBe(false);
    });

    it("answers an attendee add for the managed event or the household's events, and refuses any other (#539)", () => {
      // The subject the attendee add builds: the path's event, that event's
      // household, and the role being written. A host's grant names its own
      // event and an owner's names its household, so each reaches only its
      // own.
      const host = factory.createForUser(
        makeUser({
          id: 'user-1',
          eventsAttended: [
            {
              eventId: 'ev-1',
              role: makeRole('EventHost', [...ROLE_PERMISSION_CATALOG[SystemRole.EventHost]].map(catalogPermission)),
            },
          ],
        }),
      );
      const owner = factory.createForUser(
        householdMemberOf('hh-1', 'HouseholdOwner', [...ROLE_PERMISSION_CATALOG[SystemRole.HouseholdOwner]]),
      );
      const attendeeOf = (eventId: string, householdId: string | null) =>
        subject(ResourceType.EventAttendee, {
          eventId,
          event: { householdId },
          role: { role: { name: SystemRole.EventParticipant } },
        });

      expect(host.can(Action.create, attendeeOf('ev-1', null))).toBe(true);
      expect(host.can(Action.create, attendeeOf('ev-2', null))).toBe(false);
      expect(host.can(Action.create, attendeeOf('ev-2', 'hh-1'))).toBe(false);

      expect(owner.can(Action.create, attendeeOf('ev-2', 'hh-1'))).toBe(true);
      expect(owner.can(Action.create, attendeeOf('ev-3', 'hh-2'))).toBe(false);
      expect(owner.can(Action.create, attendeeOf('ev-4', null))).toBe(false);
    });

    describe('which roles an attendee grant gives out and takes away (#539)', () => {
      // The composed roles again. An organizer or moderator is a delegate:
      // their grants name the roles that attend an event, so they cannot
      // appoint anyone who runs it, or remove anyone who does. A host,
      // co-host, household owner or admin, and the site's Owner, hold grants
      // with no role in them.
      const ATTENDING_ROLES = [SystemRole.EventParticipant, SystemRole.EventGuest, SystemRole.EventSpectator];
      const RUNNING_ROLES = [
        SystemRole.EventHost,
        SystemRole.EventCoHost,
        SystemRole.EventOrganizer,
        SystemRole.EventModerator,
      ];
      const attendingAs = (roleName: SystemRole) =>
        factory.createForUser(
          makeUser({
            id: 'user-1',
            eventsAttended: [
              {
                eventId: 'ev-1',
                role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
              },
            ],
          }),
        );
      const attendeeAs = (roleName: SystemRole, eventId = 'ev-1') =>
        subject(ResourceType.EventAttendee, {
          eventId,
          event: { householdId: 'hh-1' },
          role: { role: { name: roleName } },
        });

      it.each([SystemRole.EventOrganizer, SystemRole.EventModerator])(
        'lets an %s add and remove the attendees who attend the event, and no one who runs it',
        (roleName) => {
          const ability = attendingAs(roleName);

          for (const role of ATTENDING_ROLES) {
            expect(ability.can(Action.create, attendeeAs(role))).toBe(true);
            expect(ability.can(Action.delete, attendeeAs(role))).toBe(true);
          }

          for (const role of RUNNING_ROLES) {
            expect(ability.can(Action.create, attendeeAs(role))).toBe(false);
            expect(ability.can(Action.delete, attendeeAs(role))).toBe(false);
          }

          expect(ability.can(Action.create, attendeeAs(SystemRole.EventParticipant, 'ev-2'))).toBe(false);
        },
      );

      it.each([SystemRole.EventOrganizer, SystemRole.EventModerator])(
        "bounds an %s's removals to those roles in the query, so the delete refuses the rest itself",
        (roleName) => {
          expect(accessibleBy(attendingAs(roleName), Action.delete).ofType('EventAttendee')).toEqual({
            OR: [{ eventId: 'ev-1', role: { is: { role: { is: { name: { in: ATTENDING_ROLES } } } } } }],
          });
        },
      );

      it('refuses an organizer an add whose subject names no role', () => {
        // Why the add always names the role it writes: a delegate's grant
        // matches only a role it can see.
        const organizer = attendingAs(SystemRole.EventOrganizer);

        expect(
          organizer.can(
            Action.create,
            subject(ResourceType.EventAttendee, { eventId: 'ev-1', event: { householdId: null } }),
          ),
        ).toBe(false);
      });

      it.each([SystemRole.EventHost, SystemRole.EventCoHost])(
        'lets an %s give out and take away every role',
        (roleName) => {
          const ability = attendingAs(roleName);

          for (const role of [...ATTENDING_ROLES, ...RUNNING_ROLES]) {
            expect(ability.can(Action.create, attendeeAs(role))).toBe(true);
            expect(ability.can(Action.delete, attendeeAs(role))).toBe(true);
          }
        },
      );

      it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
        "lets a %s give out every role on the household's events without attending them",
        (roleName) => {
          const ability = factory.createForUser(
            householdMemberOf('hh-1', roleName, [...ROLE_PERMISSION_CATALOG[roleName]]),
          );

          for (const role of RUNNING_ROLES) {
            expect(ability.can(Action.create, attendeeAs(role, 'ev-9'))).toBe(true);
          }
        },
      );

      it("lets the site's Owner give out every role on any event", () => {
        const ability = factory.createForUser(
          makeUser({
            id: 'user-1',
            roles: [makeRole('Owner', [...ROLE_PERMISSION_CATALOG[SystemRole.Owner]].map(catalogPermission))],
          }),
        );

        for (const role of RUNNING_ROLES) {
          expect(ability.can(Action.create, attendeeAs(role, 'ev-9'))).toBe(true);
        }
      });
    });
  });

  describe('an attendee answering their own RSVP (#568)', () => {
    // Every role that attends an event, the spectator included, answers for
    // itself there, on its own row in that event and no other (#458).
    const ATTENDING_ROLES = [SystemRole.EventParticipant, SystemRole.EventGuest, SystemRole.EventSpectator];
    const attendingAs = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          eventsAttended: [
            {
              eventId: 'ev-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    const rowOf = (userId: string, eventId: string) => subject(ResourceType.EventAttendee, { userId, eventId });

    it.each(ATTENDING_ROLES)("lets an %s answer on its own row in its event, and on no one else's", (roleName) => {
      const ability = attendingAs(roleName);

      expect(ability.can(Action.update, rowOf('user-1', 'ev-1'), 'status')).toBe(true);
      expect(ability.can(Action.update, rowOf('user-2', 'ev-1'), 'status')).toBe(false);
      expect(ability.can(Action.update, rowOf('user-1', 'ev-2'), 'status')).toBe(false);
    });
  });

  describe('event creation (#454)', () => {
    // Real catalog entries, composed the way a signed-in member is: `User`
    // through the roles pass, plus one household role through the household
    // pass. `create:event` covers an event outside any household; attaching
    // one to a household takes that household's own grant.
    const userRole = () => makeRole('User', [...ROLE_PERMISSION_CATALOG[SystemRole.User]].map(catalogPermission));
    const plainUser = () => factory.createForUser(makeUser({ id: 'user-1', roles: [userRole()] }));
    const memberCreating = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [userRole()],
          householdMember: [
            {
              householdId: 'hh-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    const eventIn = (householdId: string | null) => subject(ResourceType.Event, { householdId });

    it("lets any user create an event outside a household, and no user attach one to a household it isn't in", () => {
      const user = plainUser();

      expect(user.can(Action.create, eventIn(null))).toBe(true);
      expect(user.can(Action.create, eventIn('hh-1'))).toBe(false);
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin, SystemRole.HouseholdMember])(
      'lets a %s attach an event to its own household and no other',
      (roleName) => {
        const ability = memberCreating(roleName);

        expect(ability.can(Action.create, eventIn('hh-1'))).toBe(true);
        expect(ability.can(Action.create, eventIn('hh-2'))).toBe(false);
        expect(ability.can(Action.create, eventIn(null))).toBe(true);
      },
    );

    it('refuses a HouseholdGuest an event attached to the household it visits', () => {
      const ability = memberCreating(SystemRole.HouseholdGuest);

      expect(ability.can(Action.create, eventIn('hh-1'))).toBe(false);
      expect(ability.can(Action.create, eventIn(null))).toBe(true);
    });

    it('reads a subject built without householdId as an event outside any household', () => {
      // Why the create path always passes `householdId`, `null` included: the
      // matcher treats a missing field as `null`, so a subject that left it
      // out would pass `create:event` whatever household the write names.
      expect(plainUser().can(Action.create, subject(ResourceType.Event, {}))).toBe(true);
    });
  });

  describe('event deletion (#567)', () => {
    // Hosting decides who deletes an event, not authorship: the host deletes
    // it whoever created it, and a creator who no longer hosts it does not. A
    // household's owners and admins edit and cancel its events, and delete only
    // the ones they host (#168).
    const userRole = () => makeRole('User', [...ROLE_PERMISSION_CATALOG[SystemRole.User]].map(catalogPermission));
    const shipped = (roleName: SystemRole) =>
      makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission));
    const attendingAs = (roleName: SystemRole, eventId: string) =>
      factory.createForUser(
        makeUser({ id: 'user-1', roles: [userRole()], eventsAttended: [{ eventId, role: shipped(roleName) }] }),
      );
    const running = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [userRole()],
          householdMember: [{ householdId: 'hh-1', role: shipped(roleName) }],
        }),
      );
    /** An event and its attendees' roles, as the delete's write reads them. */
    const event = (
      id: string,
      createdById: string,
      { householdId = null, attendees = [] }: { attendees?: [string, SystemRole][]; householdId?: string | null } = {},
    ) =>
      subject(ResourceType.Event, {
        id,
        createdById,
        householdId,
        attendees: attendees.map(([userId, role]) => ({ userId, role: { role: { name: role } } })),
      });

    it("lets an event's host delete that event, whoever created it", () => {
      const hosted = event('ev-1', 'user-2', { attendees: [['user-1', SystemRole.EventHost]] });

      expect(attendingAs(SystemRole.EventHost, 'ev-1').can(Action.delete, hosted)).toBe(true);
    });

    it('refuses the host of one event another event they created', () => {
      const created = event('ev-2', 'user-1', { attendees: [['user-1', SystemRole.EventParticipant]] });

      expect(attendingAs(SystemRole.EventHost, 'ev-2').can(Action.delete, created)).toBe(false);
      expect(attendingAs(SystemRole.EventHost, 'ev-1').can(Action.delete, created)).toBe(false);
    });

    it('refuses a host whose role the event no longer carries, as when they are removed mid-request (#547)', () => {
      // The graph still holds the host role; the write reads the attendee rows.
      const removed = event('ev-1', 'user-1', { attendees: [['user-2', SystemRole.EventHost]] });

      expect(attendingAs(SystemRole.EventHost, 'ev-1').can(Action.delete, removed)).toBe(false);
    });

    it('refuses a co-host the event they co-host', () => {
      const coHosted = event('ev-1', 'user-2', { attendees: [['user-1', SystemRole.EventCoHost]] });

      expect(attendingAs(SystemRole.EventCoHost, 'ev-1').can(Action.delete, coHosted)).toBe(false);
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "refuses a %s a household event they created but don't host (#168)",
      (roleName) => {
        expect(running(roleName).can(Action.delete, event('ev-1', 'user-1', { householdId: 'hh-1' }))).toBe(false);
      },
    );

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "refuses a %s a date on a household event they don't host (#168)",
      (roleName) => {
        const date = subject(ResourceType.EventOccurrence, { eventId: 'ev-1', event: { householdId: 'hh-1' } });

        expect(running(roleName).can(Action.delete, date)).toBe(false);
      },
    );
  });

  describe('household invites (#162)', () => {
    // The whole shipped household role, as the household pass renders it. The
    // invite routes ask about an instance carrying the household's roster with
    // roles, because the role clause sits in the condition: given the
    // household id alone, it matches nobody.
    const holding = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          householdMember: [
            {
              householdId: 'hh-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    const attending = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          eventsAttended: [
            {
              eventId: 'ev-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    // Offering the member role, as the create route's instance always names
    // the role an invite offers; an admin is refused the admin offer (#168).
    const inviteInto = (householdId: string, members: { role: string; userId: string }[]) =>
      subject(ResourceType.Invite, {
        householdId,
        role: { name: SystemRole.HouseholdMember },
        household: { members: members.map(({ userId, role }) => ({ userId, role: { role: { name: role } } })) },
      });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      'lets a %s create and read invites in its own household and no other',
      (roleName) => {
        const ability = holding(roleName);
        const own = inviteInto('hh-1', [{ userId: 'user-1', role: roleName }]);
        const other = inviteInto('hh-2', [{ userId: 'user-1', role: roleName }]);

        for (const action of [Action.create, Action.read]) {
          expect(ability.can(action, own)).toBe(true);
          expect(ability.can(action, other)).toBe(false);
          // The household id alone carries no roster for the role clause.
          expect(ability.can(action, subject(ResourceType.Invite, { householdId: 'hh-1' }))).toBe(false);
        }
      },
    );

    it('refuses a HouseholdGuest both, even on its own row in its own household', () => {
      const ability = holding(SystemRole.HouseholdGuest);
      const own = inviteInto('hh-1', [{ userId: 'user-1', role: SystemRole.HouseholdGuest }]);

      expect(ability.can(Action.create, ResourceType.Invite)).toBe(false);
      expect(ability.can(Action.read, ResourceType.Invite)).toBe(false);
      expect(ability.can(Action.create, own)).toBe(false);
      expect(ability.can(Action.read, own)).toBe(false);
    });

    it("refuses a HouseholdMember the household's invites, and an invite that names no invite policy", () => {
      const ability = holding(SystemRole.HouseholdMember);
      const own = inviteInto('hh-1', [{ userId: 'user-1', role: SystemRole.HouseholdMember }]);

      expect(ability.can(Action.read, ResourceType.Invite)).toBe(false);
      expect(ability.can(Action.read, own)).toBe(false);
      expect(ability.can(Action.create, own)).toBe(false);
    });

    it("refuses an owner's row that belongs to another user", () => {
      const ability = holding(SystemRole.HouseholdAdmin);
      const someoneElses = inviteInto('hh-1', [{ userId: 'user-2', role: SystemRole.HouseholdOwner }]);

      expect(ability.can(Action.create, someoneElses)).toBe(false);
      expect(ability.can(Action.read, someoneElses)).toBe(false);
    });

    it('lets an event participant past the type-only create check, and not past the household instance', () => {
      // Why the create route asks about the instance: `create:event_invite`
      // reaches down to EventParticipant, and a type-only check reads no
      // conditions.
      const ability = attending(SystemRole.EventParticipant);

      expect(ability.can(Action.create, ResourceType.Invite)).toBe(true);
      expect(ability.can(Action.create, inviteInto('hh-1', []))).toBe(false);
      expect(ability.can(Action.read, ResourceType.Invite)).toBe(false);
    });
  });

  describe('event invites (#742)', () => {
    // The whole shipped role, as the pass that serves it renders it: an event
    // role per attendance of `ev-1`, a household role per membership of
    // `hh-1`, and `User` through the roles pass.
    const shipped = (roleName: SystemRole) =>
      makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission));
    const attending = (roleName: SystemRole) =>
      factory.createForUser(makeUser({ id: 'user-1', eventsAttended: [{ eventId: 'ev-1', role: shipped(roleName) }] }));
    const holding = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({ id: 'user-1', householdMember: [{ householdId: 'hh-1', role: shipped(roleName) }] }),
      );
    const signedIn = () => factory.createForUser(makeUser({ id: 'user-1', roles: [shipped(SystemRole.User)] }));

    // The list and revoke routes ask about an invite carrying its event's
    // roster with roles, because the host's role clause sits in the condition.
    const inviteTo = (
      eventId: string,
      roster: { role: SystemRole; userId: string }[],
      householdId: string | null = null,
    ) =>
      subject(ResourceType.Invite, {
        id: 'invite-1',
        eventId,
        event: {
          householdId,
          attendees: roster.map(({ userId, role }) => ({ userId, role: { role: { name: role } } })),
        },
      });

    it.each([SystemRole.EventHost, SystemRole.EventCoHost])(
      "lets the %s read and revoke the event's invites, and no other event's",
      (roleName) => {
        const ability = attending(roleName);
        const own = inviteTo('ev-1', [{ userId: 'user-1', role: roleName }]);

        expect(accessibleBy(ability, Action.read).ofType('Invite')).toEqual({
          OR: [
            {
              eventId: 'ev-1',
              event: {
                is: {
                  attendees: {
                    some: {
                      userId: 'user-1',
                      role: { is: { role: { is: { name: { in: ['EventHost', 'EventCoHost'] } } } } },
                    },
                  },
                },
              },
            },
          ],
        });
        expect(ability.can(Action.read, own)).toBe(true);
        expect(ability.can(Action.update, own, 'status')).toBe(true);
        // Revoking writes the status alone, so the grant passes no other column.
        expect(ability.can(Action.update, own, 'role')).toBe(false);
        expect(ability.can(Action.read, inviteTo('ev-2', [{ userId: 'user-1', role: roleName }]))).toBe(false);
        expect(ability.can(Action.update, inviteTo('ev-2', [{ userId: 'user-1', role: roleName }]), 'status')).toBe(
          false,
        );
        // Demoted since: the role read with the invite decides, not the one
        // the ability was built from.
        const demoted = inviteTo('ev-1', [{ userId: 'user-1', role: SystemRole.EventParticipant }]);
        expect(ability.can(Action.read, demoted)).toBe(false);
        expect(ability.can(Action.update, demoted, 'status')).toBe(false);
      },
    );

    it.each([
      SystemRole.EventParticipant,
      SystemRole.EventOrganizer,
      SystemRole.EventModerator,
      SystemRole.EventGuest,
      SystemRole.EventSpectator,
    ])("lets an %s neither read nor revoke the event's invites", (roleName) => {
      const ability = attending(roleName);
      const own = inviteTo('ev-1', [{ userId: 'user-1', role: roleName }]);

      expect(ability.can(Action.read, ResourceType.Invite)).toBe(false);
      expect(ability.can(Action.update, ResourceType.Invite, 'status')).toBe(false);
      expect(ability.can(Action.read, own)).toBe(false);
      expect(ability.can(Action.update, own, 'status')).toBe(false);
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "lets a %s reach a household event's invites through the household variant, attending or not",
      (roleName) => {
        const ability = holding(roleName);
        const ofHouseholdEvent = inviteTo('ev-1', [], 'hh-1');

        expect(accessibleBy(ability, Action.read).ofType('Invite')).toEqual({
          OR: expect.arrayContaining([{ event: { is: { householdId: 'hh-1' } } }]),
        });
        expect(ability.can(Action.read, ofHouseholdEvent)).toBe(true);
        expect(ability.can(Action.update, ofHouseholdEvent, 'status')).toBe(true);
        for (const elsewhere of [inviteTo('ev-2', [], 'hh-2'), inviteTo('ev-3', [], null)]) {
          expect(ability.can(Action.read, elsewhere)).toBe(false);
          expect(ability.can(Action.update, elsewhere, 'status')).toBe(false);
        }
      },
    );

    it.each([SystemRole.HouseholdMember, SystemRole.HouseholdGuest])(
      "lets a %s neither read nor revoke a household event's invites",
      (roleName) => {
        const ability = holding(roleName);
        const ofHouseholdEvent = inviteTo('ev-1', [], 'hh-1');

        expect(ability.can(Action.read, ofHouseholdEvent)).toBe(false);
        expect(ability.can(Action.update, ofHouseholdEvent, 'status')).toBe(false);
      },
    );

    describe('an invitee reading the event', () => {
      const openInviteTo = (inviteeId: string) => ({ inviteeId, status: InviteStatus.Pending, withheld: false });
      const privateEventWith = (invite: Record<string, unknown>) =>
        asEntity('Event', { id: 'ev-1', reach: 'Private', householdId: null, invites: [invite] });

      it('reads the event, its dates and its policy while the invite is open, through the query builder', () => {
        const ability = signedIn();
        const open = { invites: { some: { inviteeId: 'user-1', status: 'Pending', withheld: false } } };

        expect(accessibleBy(ability, Action.read).ofType('Event')).toEqual({ OR: expect.arrayContaining([open]) });
        expect(accessibleBy(ability, Action.read).ofType('EventOccurrence')).toEqual({
          OR: expect.arrayContaining([{ event: { is: open } }]),
        });
        expect(accessibleBy(ability, Action.read).ofType('EventPolicy')).toEqual({
          OR: expect.arrayContaining([{ event: { is: open } }]),
        });
      });

      it('reads a private event they hold an open invite to', () => {
        expect(signedIn().can(Action.read, privateEventWith(openInviteTo('user-1')))).toBe(true);
      });

      it.each(Object.values(InviteStatus).filter((status) => status !== InviteStatus.Pending))(
        'does not read it once the invite is %s',
        (status) => {
          expect(signedIn().can(Action.read, privateEventWith({ ...openInviteTo('user-1'), status }))).toBe(false);
        },
      );

      it('does not read it through a withheld invite, or through an invite to someone else', () => {
        const ability = signedIn();

        expect(ability.can(Action.read, privateEventWith({ ...openInviteTo('user-1'), withheld: true }))).toBe(false);
        expect(ability.can(Action.read, privateEventWith(openInviteTo('user-2')))).toBe(false);
      });

      it("gives no attendee read: the event's attendee embed is filtered through that grant", () => {
        const ability = signedIn();

        expect(PERMISSION_CATALOG.find(({ slug }) => slug === 'read:event:invitee')).toMatchObject({
          action: Action.read,
          subject: ResourceType.Event,
        });
        expect(ability.can(Action.read, ResourceType.EventAttendee)).toBe(false);
        expect(accessibleBy(ability, Action.read).ofType('EventAttendee')).toEqual({ OR: [] });
      });
    });
  });

  describe('member invites and their approval (#166)', () => {
    // The household pass renders each role for `hh-1`; the invite routes ask
    // about an instance carrying the roster, the household's settings, the
    // role the invite offers, and whether it opens awaiting approval.
    const holding = (roleName: SystemRole, slugs: readonly PermissionSlug[] = ROLE_PERMISSION_CATALOG[roleName]) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          householdMember: [{ householdId: 'hh-1', role: makeRole(roleName, [...slugs].map(catalogPermission)) }],
        }),
      );

    const invite = (
      roleName: SystemRole,
      {
        policy,
        needsApproval,
        offers = SystemRole.HouseholdMember,
        householdId = 'hh-1',
      }: {
        householdId?: string;
        needsApproval: boolean;
        offers?: SystemRole;
        policy: MemberInvitePolicy;
      },
    ) =>
      subject(ResourceType.Invite, {
        householdId,
        needsApproval,
        role: { name: offers },
        household: {
          settings: { memberInvitePolicy: policy },
          members: [{ userId: 'user-1', role: { role: { name: roleName } } }],
        },
      });

    /** How a member's invite opens under a policy: what the service asks, in its order. */
    const opensAs = (roleName: SystemRole, policy: MemberInvitePolicy, offers?: SystemRole) => {
      const ability = holding(roleName);

      if (ability.can(Action.create, invite(roleName, { policy, needsApproval: false, offers }))) {
        return 'direct';
      }

      return ability.can(Action.create, invite(roleName, { policy, needsApproval: true, offers }))
        ? 'for approval'
        : 'refused';
    };

    it.each([
      [MemberInvitePolicy.Direct, 'direct'],
      [MemberInvitePolicy.NeedsApproval, 'for approval'],
      [MemberInvitePolicy.Off, 'refused'],
    ] as const)("opens a HouseholdMember's invite under %s as %s", (policy, outcome) => {
      expect(opensAs(SystemRole.HouseholdMember, policy)).toBe(outcome);
    });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "opens a %s's invite directly whatever the policy",
      (roleName) => {
        for (const policy of Object.values(MemberInvitePolicy)) {
          expect(opensAs(roleName, policy)).toBe('direct');
          expect(opensAs(roleName, policy, SystemRole.HouseholdGuest)).toBe('direct');
        }
      },
    );

    it('refuses a HouseholdGuest under every policy', () => {
      for (const policy of Object.values(MemberInvitePolicy)) {
        expect(opensAs(SystemRole.HouseholdGuest, policy)).toBe('refused');
      }
    });

    it('lets a HouseholdMember offer the member or guest role, and never admin', () => {
      for (const policy of [MemberInvitePolicy.Direct, MemberInvitePolicy.NeedsApproval]) {
        expect(opensAs(SystemRole.HouseholdMember, policy, SystemRole.HouseholdGuest)).not.toBe('refused');
        expect(opensAs(SystemRole.HouseholdMember, policy, SystemRole.HouseholdAdmin)).toBe('refused');
        expect(opensAs(SystemRole.HouseholdMember, policy, SystemRole.HouseholdOwner)).toBe('refused');
      }
    });

    it("refuses a HouseholdMember's invite into another household, whatever its policy", () => {
      const ability = holding(SystemRole.HouseholdMember);

      for (const needsApproval of [false, true]) {
        const elsewhere = invite(SystemRole.HouseholdMember, {
          policy: MemberInvitePolicy.Direct,
          needsApproval,
          householdId: 'hh-2',
        });
        expect(ability.can(Action.create, elsewhere)).toBe(false);
      }
    });

    describe('approving and revoking', () => {
      // Carrying the role the invite offers, as the service's instance does: an
      // admin's revoke reads it (#168).
      const awaiting = (roleName: SystemRole) =>
        subject(ResourceType.Invite, {
          id: 'invite-1',
          householdId: 'hh-1',
          role: { name: SystemRole.HouseholdMember },
          household: { members: [{ userId: 'user-1', role: { role: { name: roleName } } }] },
        });

      it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])('lets a %s do both', (roleName) => {
        const ability = holding(roleName);

        expect(ability.can(Action.update, awaiting(roleName), 'approvedById')).toBe(true);
        expect(ability.can(Action.update, awaiting(roleName), 'status')).toBe(true);
      });

      it.each([SystemRole.HouseholdMember, SystemRole.HouseholdGuest])('refuses a %s both', (roleName) => {
        const ability = holding(roleName);

        expect(ability.can(Action.update, awaiting(roleName), 'approvedById')).toBe(false);
        expect(ability.can(Action.update, awaiting(roleName), 'status')).toBe(false);
      });

      // A role holding one permission and not the other, as a role a server
      // admin edits (#772) or a household restricts (#845) could: each is
      // asked about its own column, so neither passes for the other.
      it('keeps a holder of approve alone from revoking, and a holder of revoke alone from approving', () => {
        const approver = holding(SystemRole.HouseholdAdmin, ['update:household_invite:approve']);
        const revoker = holding(SystemRole.HouseholdAdmin, ['update:household_invite:revoke:as-admin']);

        expect(approver.can(Action.update, awaiting(SystemRole.HouseholdAdmin), 'approvedById')).toBe(true);
        expect(approver.can(Action.update, awaiting(SystemRole.HouseholdAdmin), 'status')).toBe(false);
        expect(revoker.can(Action.update, awaiting(SystemRole.HouseholdAdmin), 'status')).toBe(true);
        expect(revoker.can(Action.update, awaiting(SystemRole.HouseholdAdmin), 'approvedById')).toBe(false);
      });
    });
  });

  describe("approving a member's game share (#810)", () => {
    // The approval is bound to `approvedAt`, the column only an approval
    // writes, so it passes no other update on a share: a household owner or
    // admin can't move another member's share to another household or game on
    // the strength of it.
    const holding = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          householdMember: [
            {
              householdId: 'hh-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    const waiting = (roleName: SystemRole) =>
      subject(ResourceType.GameShare, {
        id: 'share-1',
        householdId: 'hh-1',
        sharedById: 'user-2',
        approvedAt: null,
        game: { deletedAt: null, createdById: 'user-2' },
        household: { members: [{ userId: 'user-1', role: { role: { name: roleName } } }] },
      });

    it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
      "lets a %s approve another member's waiting share, and change no other column of it",
      (roleName) => {
        const ability = holding(roleName);

        expect(ability.can(Action.update, waiting(roleName), 'approvedAt')).toBe(true);
        expect(ability.can(Action.update, waiting(roleName), 'householdId')).toBe(false);
        expect(ability.can(Action.update, waiting(roleName), 'gameId')).toBe(false);
      },
    );
  });

  describe('acting on the household admin role (#168)', () => {
    // Only a household owner makes someone a household admin, changes a
    // household admin's role, removes one, invites with that role or revokes
    // an invite offering it. A household admin does each for the member and
    // guest roles, so one household admin can't promote another, remove the
    // rest, or overturn the owner's offer. The routes ask about an instance
    // carrying the target's or the offer's role beside the roster.
    const holding = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          householdMember: [
            {
              householdId: 'hh-1',
              role: makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
            },
          ],
        }),
      );
    const roster = (actor: SystemRole) => ({ members: [{ userId: 'user-1', role: { role: { name: actor } } }] });
    const memberRow = (actor: SystemRole, target: SystemRole, userId = 'user-2') =>
      subject(ResourceType.HouseholdMember, {
        householdId: 'hh-1',
        userId,
        role: { role: { name: target } },
        household: roster(actor),
      });
    const inviteOffering = (actor: SystemRole, offers: SystemRole) =>
      subject(ResourceType.Invite, { householdId: 'hh-1', role: { name: offers }, household: roster(actor) });
    const openInviteOffering = (actor: SystemRole, offers: SystemRole) =>
      subject(ResourceType.Invite, {
        id: 'invite-1',
        householdId: 'hh-1',
        role: { name: offers },
        household: roster(actor),
      });

    describe('changing a role and removing', () => {
      it.each([SystemRole.HouseholdMember, SystemRole.HouseholdGuest])(
        'lets a HouseholdAdmin manage a %s',
        (target) => {
          const ability = holding(SystemRole.HouseholdAdmin);

          expect(ability.can(Action.manage, memberRow(SystemRole.HouseholdAdmin, target))).toBe(true);
        },
      );

      it.each([SystemRole.HouseholdAdmin, SystemRole.HouseholdOwner])('refuses a HouseholdAdmin a %s', (target) => {
        const ability = holding(SystemRole.HouseholdAdmin);

        expect(ability.can(Action.manage, memberRow(SystemRole.HouseholdAdmin, target))).toBe(false);
        expect(ability.can(Action.delete, memberRow(SystemRole.HouseholdAdmin, target))).toBe(false);
      });

      it('refuses a HouseholdAdmin their own row, which they leave through the leave grant instead', () => {
        const ability = holding(SystemRole.HouseholdAdmin);
        const own = memberRow(SystemRole.HouseholdAdmin, SystemRole.HouseholdAdmin, 'user-1');

        expect(ability.can(Action.manage, own)).toBe(false);
        expect(ability.can(Action.delete, own)).toBe(true);
      });

      it.each([SystemRole.HouseholdAdmin, SystemRole.HouseholdMember, SystemRole.HouseholdGuest])(
        'lets a HouseholdOwner manage a %s',
        (target) => {
          const ability = holding(SystemRole.HouseholdOwner);

          expect(ability.can(Action.manage, memberRow(SystemRole.HouseholdOwner, target))).toBe(true);
        },
      );

      it("refuses a HouseholdOwner's grant once the roster names them a household admin", () => {
        // The graph was built while they owned the household; the roster read
        // under the lock, after their ownership transfer landed, decides.
        const ability = holding(SystemRole.HouseholdOwner);

        expect(ability.can(Action.manage, memberRow(SystemRole.HouseholdAdmin, SystemRole.HouseholdAdmin))).toBe(false);
        expect(ability.can(Action.create, inviteOffering(SystemRole.HouseholdAdmin, SystemRole.HouseholdAdmin))).toBe(
          false,
        );
        expect(
          ability.can(
            Action.update,
            openInviteOffering(SystemRole.HouseholdAdmin, SystemRole.HouseholdAdmin),
            'status',
          ),
        ).toBe(false);
      });
    });

    describe('inviting', () => {
      it.each([SystemRole.HouseholdMember, SystemRole.HouseholdGuest])(
        'lets a HouseholdAdmin invite as %s',
        (offers) => {
          const ability = holding(SystemRole.HouseholdAdmin);

          expect(ability.can(Action.create, inviteOffering(SystemRole.HouseholdAdmin, offers))).toBe(true);
        },
      );

      it.each([SystemRole.HouseholdAdmin, SystemRole.HouseholdOwner])(
        'refuses a HouseholdAdmin an invite offering %s',
        (offers) => {
          const ability = holding(SystemRole.HouseholdAdmin);

          expect(ability.can(Action.create, inviteOffering(SystemRole.HouseholdAdmin, offers))).toBe(false);
        },
      );

      it('lets a HouseholdOwner invite as an admin', () => {
        const ability = holding(SystemRole.HouseholdOwner);

        expect(ability.can(Action.create, inviteOffering(SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin))).toBe(
          true,
        );
      });
    });

    describe('revoking', () => {
      it.each([SystemRole.HouseholdMember, SystemRole.HouseholdGuest])(
        'lets a HouseholdAdmin revoke an invite offering %s',
        (offers) => {
          const ability = holding(SystemRole.HouseholdAdmin);

          expect(ability.can(Action.update, openInviteOffering(SystemRole.HouseholdAdmin, offers), 'status')).toBe(
            true,
          );
        },
      );

      it('refuses a HouseholdAdmin the revoke of an invite offering admin, and lets the owner revoke it', () => {
        const admin = holding(SystemRole.HouseholdAdmin);
        const owner = holding(SystemRole.HouseholdOwner);

        expect(
          admin.can(Action.update, openInviteOffering(SystemRole.HouseholdAdmin, SystemRole.HouseholdAdmin), 'status'),
        ).toBe(false);
        expect(
          owner.can(Action.update, openInviteOffering(SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin), 'status'),
        ).toBe(true);
      });

      it('refuses a HouseholdAdmin a revoke on an invite that carries no offered role', () => {
        // Why the service reads the invite's role onto the instance: without
        // it, the admin's grant matches nothing.
        const ability = holding(SystemRole.HouseholdAdmin);
        const roleless = subject(ResourceType.Invite, {
          id: 'invite-1',
          householdId: 'hh-1',
          household: roster(SystemRole.HouseholdAdmin),
        });

        expect(ability.can(Action.update, roleless, 'status')).toBe(false);
      });

      it('leaves a HouseholdAdmin no revoke through another column', () => {
        const ability = holding(SystemRole.HouseholdAdmin);
        const offer = openInviteOffering(SystemRole.HouseholdAdmin, SystemRole.HouseholdMember);

        expect(ability.can(Action.update, offer, 'role')).toBe(false);
      });
    });
  });

  describe('staff grants (#244)', () => {
    // The composed staff roles, rendered through the GLOBAL `roles` pass — the
    // one that supplies neither `householdId` nor `eventId`. Before #244 that
    // was the whole problem twice over: 77 of Admin's grants were templated on
    // a coordinate this pass never supplies, so they rendered to clauses
    // matching nothing, and `manage:content:moderate` — an unconditioned
    // `manage` on 'all' — made that irrelevant by granting everything anyway.
    // These assertions are on the composed role, because the ceiling is what
    // every grant the role carries unions to, not what one entry says.
    const staff = (roleName: SystemRole) =>
      factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission))],
        }),
      );

    it.each([SystemRole.Admin, SystemRole.Moderator])(
      'gives %s no wildcard write — `manage` on `all` is Owner alone',
      (roleName) => {
        const ability = staff(roleName);

        expect(ability.can(Action.manage, asEntity('Household', { id: 'hh-1' }))).toBe(false);
        expect(ability.can(Action.update, asEntity('UserProfile', { userId: 'someone-else' }))).toBe(false);
      },
    );

    it('lets an Admin administer a household it is no member of', () => {
      const ability = staff(SystemRole.Admin);

      // `{}` is the unfiltered clause: no household predicate at all, which is
      // the only shape that can reach a household the actor has no row in.
      expect(accessibleBy(ability, Action.manage).ofType('HouseholdMember')).toEqual({});
      expect(accessibleBy(ability, Action.delete).ofType('Household')).toEqual({});
    });

    it('withholds from an Admin what the floor does not name', () => {
      const ability = staff(SystemRole.Admin);

      // `update:household` was one of the 77 inert grants and is deliberately
      // not in the floor: staff may read a household's roster and soft-delete
      // the household, not edit it. A floor, not a mirror. The one `update`
      // staff hold on a household is restore (#175), and its condition reaches
      // tombstones only: every edit path also filters `deletedAt: null`, so
      // the two never both match.
      expect(accessibleBy(ability, Action.update).ofType('Household')).toEqual({
        OR: [{ deletedAt: { not: null } }],
      });
      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-1', deletedAt: null }))).toBe(false);
      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-1', deletedAt: new Date() }))).toBe(true);

      // Ownership transfer is NOT staff authority, and this is the assertion
      // that keeps it out. A slug for it was seeded and then removed:
      // `transferOwnership` refuses any actor who is not an owning member, so
      // the grant passed the route gate and bought nothing but a widened gate.
      // Driven end-to-end in `apps/api-e2e/src/permissions/staff-grant-seeds.spec.ts`.
      expect(accessibleBy(ability, Action.update).ofType('HouseholdRole')).toEqual({ OR: [] });

      // Nor does it carry an ORDINARY ability. Voting is bound to the actor's
      // own attendee row, so it belongs to whatever event role they attend
      // under; `Admin` held it for a while, and all that bought was letting an
      // Admin attending as a spectator vote. `{ OR: [] }` is deny-all.
      expect(accessibleBy(ability, Action.create).ofType('EventGameVote')).toEqual({ OR: [] });
    });

    it('elevates an Admin by union with User, not by repeating it', () => {
      const composed = factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [SystemRole.User, SystemRole.Admin].map((roleName) =>
            makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission)),
          ),
        }),
      );

      // Each role contributes what the other does not. `create:household` is
      // `User`'s, and the Admin list no longer repeats it; the household floor
      // is the Admin role's, and `User` has never had it. Composed, the actor
      // holds both — which is why removing the repetition changed no outcome,
      // and why `Admin` on its own is now a DOWNGRADE rather than an elevation.
      expect(composed.can(Action.create, asEntity('Household', {}))).toBe(true);
      expect(accessibleBy(composed, Action.delete).ofType('Household')).toEqual({});

      expect(staff(SystemRole.Admin).can(Action.create, asEntity('Household', {}))).toBe(false);
    });

    it('lets an ordinary User edit and delete the games it created, and no others', () => {
      // The one EXPANSION in #244's trim, and the only part of it a user can
      // observe. `update:game:own`/`delete:game:own` were `Admin`-only, where
      // `Admin`'s own unconditioned `update:game`/`delete:game` subsumed them —
      // so nobody could edit a game they had created. They are `User`'s now,
      // which is what the domain already assumed: an imported game is public
      // and server-owned, a user-created one may be private and is its
      // creator's to change.
      //
      // Asserted as the Prisma clause rather than a boolean because that is
      // what `game.service.ts` actually feeds its `where` — and because
      // `delete:game:own` reaches a HARD delete, so the narrowing to
      // `createdById` is the whole of what stops one user destroying another's
      // row.
      const user = factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [makeRole(SystemRole.User, [...ROLE_PERMISSION_CATALOG[SystemRole.User]].map(catalogPermission))],
        }),
      );

      for (const action of [Action.update, Action.delete]) {
        expect(accessibleBy(user, action).ofType('Game')).toEqual({ OR: [{ createdById: 'user-1' }] });
      }

      expect(user.can(Action.delete, asEntity('Game', { createdById: 'user-1' }))).toBe(true);
      expect(user.can(Action.delete, asEntity('Game', { createdById: 'someone-else' }))).toBe(false);
    });

    it('lets an ordinary User read the games it created, a friend’s that reach friends, a friend of a friend’s that reach friends of friends, those of its extended network that reach it, every Public one and the ones shared with it, and no others', () => {
      // The clause the game list, the by-id read and search all put in their
      // `where` (#472). Before, `read:game` carried no condition, so this was
      // `{}`: every signed-in user read every private game. A friend of a
      // friend, or anyone else in the creator's extended network, whom a block
      // separates from the creator is not let in (#496, #497).
      // A share reaches its recipient once it is in effect, and a block
      // between the game's creator and a named recipient vetoes it (#810).
      const user = factory.createForUser(
        makeUser({
          id: 'user-1',
          roles: [makeRole(SystemRole.User, [...ROLE_PERMISSION_CATALOG[SystemRole.User]].map(catalogPermission))],
        }),
      );
      const acceptedFriendOfUser1 = {
        OR: [
          { friendshipsRequested: { some: { addresseeId: 'user-1', status: 'Accepted' } } },
          { friendshipsReceived: { some: { requesterId: 'user-1', status: 'Accepted' } } },
        ],
      };
      const blockWithUser1 = {
        OR: [
          { friendshipsRequested: { some: { addresseeId: 'user-1', status: 'Blocked' } } },
          { friendshipsReceived: { some: { requesterId: 'user-1', status: 'Blocked' } } },
        ],
      };

      expect(accessibleBy(user, Action.read).ofType('Game')).toEqual({
        OR: [
          {
            deletedAt: null,
            OR: [
              {
                shares: { some: { userId: 'user-1', approvedAt: { not: null } } },
                createdBy: { is: { NOT: blockWithUser1 } },
              },
              {
                shares: {
                  some: {
                    approvedAt: { not: null },
                    household: { is: { deletedAt: null, members: { some: { userId: 'user-1' } } } },
                  },
                },
              },
            ],
          },
          { deletedAt: null, reach: 'Public' },
          {
            deletedAt: null,
            AND: [
              { reach: 'ExtendedNetwork' },
              {
                createdBy: {
                  is: {
                    extendedNetwork: { some: { otherUserId: 'user-1', steps: { lte: 3 } } },
                    NOT: blockWithUser1,
                  },
                },
              },
            ],
          },
          {
            deletedAt: null,
            AND: [
              { reach: 'FriendsOfFriends' },
              {
                createdBy: {
                  is: {
                    OR: [
                      {
                        friendshipsRequested: {
                          some: { status: 'Accepted', addressee: { is: acceptedFriendOfUser1 } },
                        },
                      },
                      {
                        friendshipsReceived: { some: { status: 'Accepted', requester: { is: acceptedFriendOfUser1 } } },
                      },
                    ],
                    NOT: blockWithUser1,
                  },
                },
              },
            ],
          },
          {
            deletedAt: null,
            reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
            createdBy: {
              is: {
                OR: [
                  { friendshipsRequested: { some: { addresseeId: 'user-1', status: 'Accepted' } } },
                  { friendshipsReceived: { some: { requesterId: 'user-1', status: 'Accepted' } } },
                ],
              },
            },
          },
          { deletedAt: null, createdById: 'user-1' },
        ],
      });
    });

    it('gives a Moderator content removal without household administration', () => {
      const ability = staff(SystemRole.Moderator);

      expect(accessibleBy(ability, Action.delete).ofType('Play')).toEqual({});
      expect(accessibleBy(ability, Action.delete).ofType('Household')).toEqual({ OR: [] });
      expect(accessibleBy(ability, Action.manage).ofType('HouseholdMember')).toEqual({ OR: [] });
    });

    it.each([SystemRole.Admin, SystemRole.Moderator])('reads every subject as %s, through one grant', (roleName) => {
      // `read:public_content` is a `read` on 'all', so staff reads are already
      // unfiltered and a `read:*:administer` slug would grant nothing. This is
      // pinned because the floor's shape depends on it: if this ever stops
      // being `{}`, the read variants have to be seeded.
      expect(accessibleBy(staff(roleName), Action.read).ofType('Household')).toEqual({});
      expect(accessibleBy(staff(roleName), Action.read).ofType('HouseholdMember')).toEqual({});
    });
  });

  describe('household recovery grants (#175)', () => {
    // What `deleteHousehold` issues each owner: the shipped restore slug as a
    // `UserPermission` pinned to one household, with an expiry. Built from the
    // catalog entry so the condition under test is the one that seeds.
    const recoveryGrant = (resourceId: string, expiresAt: Date | null = null) => {
      const { action, subject, conditions, fields, inverted } = catalogPermission('update:household:restore');

      return makeUserPermission({
        resourceType: ResourceType.Household,
        resourceId,
        expiresAt,
        permission: { action, subject, conditions, fields, inverted },
      });
    };

    it('renders to the one household, and only while it is deleted', () => {
      const ability = factory.createForUser(makeUser({ permissions: [recoveryGrant('hh-1')] }));

      // The query `restoreHousehold` scopes its write by. `not: null` is a
      // Prisma operator `@casl/prisma` has to parse; this is where that is
      // proven rather than assumed.
      expect(accessibleBy(ability, Action.update).ofType('Household')).toEqual({
        OR: [{ deletedAt: { not: null }, id: 'hh-1' }],
      });
    });

    it('matches the named household while it is deleted, and neither a live one nor another tombstone', () => {
      const ability = factory.createForUser(makeUser({ permissions: [recoveryGrant('hh-1')] }));

      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-1', deletedAt: new Date() }))).toBe(true);
      // A grant that outlived its restore would otherwise be a live edit right.
      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-1', deletedAt: null }))).toBe(false);
      expect(ability.can(Action.update, asEntity('Household', { id: 'hh-2', deletedAt: new Date() }))).toBe(false);
    });

    it('authorizes nothing once the window has passed', () => {
      const ability = factory.createForUser(
        makeUser({ permissions: [recoveryGrant('hh-1', new Date(Date.now() - 1_000))] }),
      );

      expect(accessibleBy(ability, Action.update).ofType('Household')).toEqual({ OR: [] });
    });
  });

  describe('the AnonymousUser floor (#484)', () => {
    // The composed role an anonymous user holds INSTEAD of `User`, rendered
    // through the same global `roles` pass. Anyone can open an anonymous
    // session, so what this ability reaches is what the whole internet reaches.
    const anonymous = () =>
      factory.createForUser(
        makeUser({
          id: 'anon-1',
          roles: [
            makeRole(
              SystemRole.AnonymousUser,
              [...ROLE_PERMISSION_CATALOG[SystemRole.AnonymousUser]].map(catalogPermission),
            ),
          ],
        }),
      );

    it('reads the Public collection entries that are not tombstoned, and no other collection row', () => {
      expect(accessibleBy(anonymous(), Action.read).ofType('GameCollection')).toEqual({
        OR: [{ deletedAt: null, reach: 'Public' }],
      });
    });

    // An anonymous user reads Public games, and their platform games through
    // the game's reach, since a platform game has none of its own (#1076).
    it('reads the live Public games and their platform games, and no other row of either (#1076)', () => {
      const ability = anonymous();

      expect(accessibleBy(ability, Action.read).ofType('Game')).toEqual({ OR: [{ deletedAt: null, reach: 'Public' }] });
      expect(accessibleBy(ability, Action.read).ofType('PlatformGame')).toEqual({
        OR: [{ game: { is: { deletedAt: null, reach: 'Public' } } }],
      });
    });

    it('writes nothing, and reads no other subject', () => {
      const ability = anonymous();

      for (const action of [Action.create, Action.update, Action.delete]) {
        expect(ability.can(action, 'GameCollection')).toBe(false);
        expect(ability.can(action, 'Game')).toBe(false);
        expect(ability.can(action, 'PlatformGame')).toBe(false);
      }

      // `DataGatewaySearch` among them: an anonymous user searches the game
      // catalog, and never asks the DataGateways on the server's credentials (#1076).
      for (const subjectType of ['Household', 'Event', 'User', 'UserProfile', 'DataGatewaySearch'] as const) {
        expect(ability.can(Action.read, subjectType)).toBe(false);
      }
    });
  });

  /**
   * The Owner-only gate for transfer-ownership (#158) and the tightened
   * `update:household` condition (#160). Both are relation-traversing, so they
   * are asserted STRUCTURALLY for the reason documented above; what matters is
   * that the templates render and that the field paths are ones Prisma accepts.
   */
  describe('ownership transfer rules (#158, #160)', () => {
    const OWNER_OR_ADMIN = { in: ['HouseholdOwner', 'HouseholdAdmin'] };

    // Real catalog entries, as in the #155 block above.
    const transferOwnership = () => catalogPermission('update:household_role:transfer-ownership');
    const updateHousehold = () => catalogPermission('update:household');

    const holder = (roleName: string, permissions: ReturnType<typeof makePermission>[]) =>
      makeUser({
        id: 'user-1',
        householdMember: [{ householdId: 'hh-1', role: makeRole(roleName, permissions) }],
      });

    describe('update:household_role:transfer-ownership', () => {
      it('reaches the household only through the member row, never a field HouseholdRole lacks', () => {
        const ability = factory.createForUser(holder('HouseholdOwner', [transferOwnership()]));
        const conditions = permissionRules(ability).at(-1)?.conditions;

        expect(conditions).toEqual({
          householdMember: {
            is: {
              household: {
                is: {
                  id: 'hh-1',
                  members: { some: { userId: 'user-1', role: { is: { role: { is: { name: 'HouseholdOwner' } } } } } },
                },
              },
            },
          },
        });
        // HouseholdRole carries neither of these; the pre-#241 shape used both.
        expect(conditions).not.toHaveProperty('householdId');
        expect(conditions).not.toHaveProperty('members');
      });

      it('is the ONLY update/manage grant on HouseholdRole in the whole catalog, which is what makes the gate owner-only', () => {
        // `can(update, HouseholdRole)` is the controller gate. It can only stay
        // owner-only while no other slug ANYWHERE grants update (or manage,
        // which implies it) on this subject.
        //
        // Read from PERMISSION_CATALOG, not from a fixture. The fixture version
        // of this test built an ability from one hand-made HouseholdOwner grant,
        // so it counted the rule it had just supplied and could not observe a
        // second grant arriving from another role — which is how
        // `update:household_role:transfer-ownership:administer` reached the
        // global Admin role with this test green and the comment on
        // `household-member.controller.ts` quietly false.
        const grants = PERMISSION_CATALOG.filter(
          (permission) =>
            permission.subject === ResourceType.HouseholdRole &&
            [Action.update, Action.manage].includes(permission.action as 'update' | 'manage'),
        ).map((permission) => permission.slug);

        expect(grants).toEqual(['update:household_role:transfer-ownership']);
      });

      it('does not confer the gate on an admin who holds no such grant', () => {
        // The role catalog withholds the grant from HouseholdAdmin through
        // `HOUSEHOLD_OWNER_ONLY`, and `role-permission.catalog.spec.ts` pins that.
        // This fixture holds only `update:household`, so it asserts the
        // consequence alone: an admin without the grant fails the gate.
        const ability = factory.createForUser(holder('HouseholdAdmin', [updateHousehold()]));

        expect(ability.can(Action.update, asEntity('HouseholdRole', { id: 'hr-1' }))).toBe(false);
      });

      it('pins the grant to the household the owner role came from', () => {
        const user = makeUser({
          id: 'user-1',
          householdMember: [
            { householdId: 'hh-1', role: makeRole('HouseholdOwner', [transferOwnership()]) },
            { householdId: 'hh-2', role: makeRole('HouseholdMember', []) },
          ],
        });

        const rendered = permissionRules(factory.createForUser(user))
          .filter((rule) => rule.subject === ResourceType.HouseholdRole)
          .map(
            (rule) =>
              (rule.conditions as { householdMember: { is: { household: { is: { id: string } } } } }).householdMember.is
                .household.is.id,
          );

        expect(rendered).toEqual(['hh-1']);
      });

      it('renders every template variable to a non-empty value', () => {
        const ability = factory.createForUser(holder('HouseholdOwner', [transferOwnership()]));
        const conditions = permissionRules(ability).at(-1)?.conditions;

        // An empty leaf is the symptom of a variable rendered out of context — a
        // match-nothing clause rather than a visible failure (#234, #244).
        expect(stringLeaves(conditions)).not.toContain('');
      });
    });

    describe('update:household — tightened condition (#160)', () => {
      it('requires an owner/admin membership, not merely a membership', () => {
        const ability = factory.createForUser(holder('HouseholdOwner', [updateHousehold()]));
        const conditions = permissionRules(ability).at(-1)?.conditions;

        expect(conditions).toEqual({
          id: 'hh-1',
          members: { some: { userId: 'user-1', role: { is: { role: { is: { name: OWNER_OR_ADMIN } } } } } },
        });
      });

      it('still admits admins, which is why the transfer gate cannot live on this subject', () => {
        // `accessibleBy` unions every rule for an (action, subject) pair, so a
        // narrower Household+update rule could not have restricted this to owners.
        const ability = factory.createForUser(holder('HouseholdAdmin', [updateHousehold()]));
        const conditions = permissionRules(ability).at(-1)?.conditions as {
          members: { some: { role: { is: { role: { is: { name: { in: string[] } } } } } } };
        };

        expect(conditions.members.some.role.is.role.is.name.in).toContain('HouseholdAdmin');
      });
    });
  });

  // An event chat is read by the event's attendees and by nobody else, the
  // elevated users included. The factory denies the chat message type after
  // the server and household roles, and an event role's grant, bound to the
  // event attended, is the one thing that lets an attendee in.
  describe('event chat, which only event attendance grants (#1543)', () => {
    // The chat read as an event role holds it: bound to the event attended.
    const readChat = makePermission({
      id: 'perm-read-chat',
      slug: 'read:event_chat_message',
      action: Action.read,
      subject: ResourceType.EventChatMessage,
      conditions: { eventId: '{{ eventId }}' },
      riskLevel: RiskLevel.Medium,
    });
    const shipped = (roleName: SystemRole) =>
      makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission));
    const attending = (eventId: string) => ({ eventId, role: makeRole(SystemRole.EventParticipant, [readChat]) });
    const rolesScoped = (scope: RoleScope) => Object.values(SystemRole).filter((role) => ROLE_SCOPE[role] === scope);
    // A fresh object each time: `subject()` tags the object it is given.
    const chatIn = (eventId: string, rest: Record<string, unknown> = {}) =>
      subject(ResourceType.EventChatMessage, { eventId, ...rest });

    it('refuses the Owner, an Admin and a Moderator who do not attend the event, on read and on every action', () => {
      for (const roleName of [SystemRole.Owner, SystemRole.Admin, SystemRole.Moderator]) {
        // Elevation adds a server role to the base one, so both are held.
        const ability = factory.createForUser(makeUser({ roles: [shipped(SystemRole.User), shipped(roleName)] }));

        expect({ roleName, reads: ability.can(Action.read, ResourceType.EventChatMessage) }).toEqual({
          roleName,
          reads: false,
        });
        expect({ roleName, reads: ability.can(Action.read, chatIn('e1')) }).toEqual({ roleName, reads: false });
        // What a list query is filtered by: no row at all.
        expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });

        for (const action of Object.values(Action)) {
          expect({ roleName, action, can: ability.can(action, ResourceType.EventChatMessage) }).toEqual({
            roleName,
            action,
            can: false,
          });
          expect({ roleName, action, can: ability.can(action, chatIn('e1')) }).toEqual({
            roleName,
            action,
            can: false,
          });
        }

        // The denial is on chat alone: the role's reach elsewhere stands.
        expect(ability.can(Action.read, asEntity('Household', { id: 'hh-1' }))).toBe(true);
      }
    });

    // An elevated user who attends is admitted as that attendee: the Owner's
    // manage:all and the read of every type an Admin and a Moderator hold add
    // nothing, and take nothing away.
    it.each([SystemRole.Owner, SystemRole.Admin, SystemRole.Moderator])(
      'admits the %s attending as EventParticipant to that event only',
      (roleName) => {
        const ability = factory.createForUser(
          makeUser({ roles: [shipped(SystemRole.User), shipped(roleName)], eventsAttended: [attending('e1')] }),
        );

        expect(ability.can(Action.read, chatIn('e1'))).toBe(true);
        expect(ability.can(Action.read, chatIn('e2'))).toBe(false);
        expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [{ eventId: 'e1' }] });
        // A route's type-level gate passes for an attendee; the row decides.
        expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(true);
        // Attending gives back what the event role grants, and nothing more.
        expect(ability.can(Action.delete, chatIn('e1'))).toBe(false);
      },
    );

    // A host's removal deletes the attendee's role and keeps the row, so the
    // graph still lists the event, with no role to grant anything.
    it('refuses an elevated attendee whom a host removed from the event', () => {
      const ability = factory.createForUser(
        makeUser({
          roles: [shipped(SystemRole.User), shipped(SystemRole.Admin)],
          eventsAttended: [{ eventId: 'e1', role: null }],
        }),
      );

      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(ability.can(Action.read, chatIn('e1'))).toBe(false);
    });

    it("gives a household owner of the event's household nothing on chat", () => {
      const owning = { householdId: 'hh-1', role: shipped(SystemRole.HouseholdOwner) };
      // With no server role beyond the base one, and elevated on top of it.
      for (const serverRoles of [[SystemRole.User], [SystemRole.User, SystemRole.Admin]]) {
        const ability = factory.createForUser(makeUser({ roles: serverRoles.map(shipped), householdMember: [owning] }));

        expect({ serverRoles, reads: ability.can(Action.read, ResourceType.EventChatMessage) }).toEqual({
          serverRoles,
          reads: false,
        });
        expect({
          serverRoles,
          reads: ability.can(Action.read, chatIn('e1', { event: { householdId: 'hh-1' } })),
        }).toEqual({ serverRoles, reads: false });
        expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });
      }
    });

    // No household role ships with either permission. An Owner's edits to the
    // permission catalog could give a household role one, and the factory
    // refuses it all the same: the household roles come before the denial.
    it("admits nothing through a household role holding a chat permission bound to the event's household (#1543)", () => {
      const readHouseholdChat = makePermission({
        action: Action.read,
        subject: ResourceType.EventChatMessage,
        conditions: { event: { is: { householdId: '{{ householdId }}' } } },
      });
      const owning = {
        householdId: 'hh-1',
        role: makeRole(SystemRole.HouseholdOwner, [readHouseholdChat, catalogPermission('read:public_content')]),
      };
      const chatOfHousehold = (eventId: string) => chatIn(eventId, { event: { householdId: 'hh-1' } });

      const ability = factory.createForUser(makeUser({ roles: [shipped(SystemRole.User)], householdMember: [owning] }));

      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(ability.can(Action.read, chatOfHousehold('e1'))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });
      // The role's read of every type still reaches the others.
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-2' }))).toBe(true);

      // Attending one of the household's events opens that event's chat only.
      const attendee = factory.createForUser(
        makeUser({ householdMember: [owning], eventsAttended: [attending('e1')] }),
      );

      expect(attendee.can(Action.read, chatOfHousehold('e1'))).toBe(true);
      expect(attendee.can(Action.read, chatOfHousehold('e2'))).toBe(false);
      expect(accessibleBy(attendee, Action.read).ofType('EventChatMessage')).toEqual({ OR: [{ eventId: 'e1' }] });
    });

    // The event roles are applied after the denial, so a grant of theirs that
    // reached chat beyond the event attended would undo it.
    it('lets no shipped event role reach the chat of an event its holder does not attend', () => {
      for (const roleName of rolesScoped('event')) {
        const ability = factory.createForUser(
          makeUser({ eventsAttended: [{ eventId: 'e1', role: shipped(roleName) }] }),
        );

        expect({ roleName, reads: ability.can(Action.read, chatIn('e2')) }).toEqual({ roleName, reads: false });
      }
    });

    // A direct permission's rule is on the row's `resourceType`, and its
    // conditions render with the user alone.
    const directOnChat = (overrides: Partial<Omit<UserPermissionWithPermission, 'permission'>> = {}) =>
      makeUserPermission({
        resourceType: ResourceType.EventChatMessage,
        ...overrides,
        permission: { id: 'perm-chat-direct', action: Action.read, subject: ResourceType.EventChatMessage },
      });

    it('honours a direct denial on chat over an attendee grant', () => {
      const ability = factory.createForUser(
        makeUser({ eventsAttended: [attending('e1')], permissions: [directOnChat({ inverted: true })] }),
      );

      expect(ability.can(Action.read, chatIn('e1'))).toBe(false);
      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });
    });

    it('skips a direct allow on chat, as it skips a wildcard', () => {
      const ability = factory.createForUser(
        makeUser({
          permissions: [
            directOnChat(),
            directOnChat({ resourceId: 'message-1' }),
            // A direct permission that allows, given on a permission that is a
            // denial, is an allow.
            makeUserPermission({
              inverted: false,
              resourceType: ResourceType.EventChatMessage,
              permission: { action: Action.read, subject: ResourceType.EventChatMessage, inverted: true },
            }),
          ],
        }),
      );

      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(ability.can(Action.read, chatIn('e1', { id: 'message-1' }))).toBe(false);
      expect(permissionRules(ability)).toHaveLength(0);
    });

    it('refuses a plugin holding read:public_content', () => {
      const ability = factory.createForPlugin({
        plugin: { id: 'plugin-1', slug: 'acme.demo-plugin' },
        unit: { scopeType: 'Server' },
        servable: true,
        corePermissions: [catalogPermission('read:public_content')],
        ownGrantSlugs: [],
      });

      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(ability.can(Action.read, chatIn('e1'))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });
      // The grant still reads every other type.
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-1' }))).toBe(true);
    });

    it('refuses an API key whatever its owner attends', () => {
      const manageAll = catalogPermission('manage:all');
      const keyOwner = makeUser({
        roles: [makeRole(SystemRole.Owner, [manageAll])],
        eventsAttended: [attending('e1')],
      });
      // A key scope on `all` is refused when a key is made, and one an
      // existing row carries builds its allow all the same.
      const key = makeApiKey([makeScope(readChat), makeScope(manageAll)]);

      const [ownerHalf, keyHalf] = factory.createForApiKeyActor(keyOwner, key);

      // The key's owner reads the chat they attend, so the key's half refuses.
      expect(ownerHalf.can(Action.read, chatIn('e1'))).toBe(true);
      expect(keyHalf.can(Action.read, chatIn('e1'))).toBe(false);
      expect(keyHalf.can(Action.read, ResourceType.EventChatMessage)).toBe(false);
      expect(accessibleBy(keyHalf, Action.read).ofType('EventChatMessage')).toEqual({ OR: [] });
      // Both key scopes built their allow: the key reaches every other type.
      expect(permissionRules(keyHalf)).toHaveLength(2);
      expect(keyHalf.can(Action.read, asEntity('Household', { id: 'hh-1' }))).toBe(true);
    });

    it('leaves the system actor manage:all', () => {
      const ability = factory.createForSystem('cascade:event-delete');

      expect(ability.rules).toEqual([{ action: Action.manage, subject: 'all' }]);
      expect(ability.can(Action.read, ResourceType.EventChatMessage)).toBe(true);
      expect(ability.can(Action.delete, chatIn('e1'))).toBe(true);
      expect(accessibleBy(ability, Action.read).ofType('EventChatMessage')).toEqual({});
    });
  });

  // A private play note is its author's alone, the elevated users included. The
  // factory denies everyone else's last, after the direct permissions, so no
  // role's reach and no edit to the permission catalog opens one.
  describe('play notes, private from every role (#2011)', () => {
    const AUTHOR = 'author-1';
    const ELEVATED = [SystemRole.Owner, SystemRole.Admin, SystemRole.Moderator] as const;
    const shipped = (roleName: SystemRole) =>
      makeRole(roleName, [...ROLE_PERMISSION_CATALOG[roleName]].map(catalogPermission));
    // Elevation adds a server role to the base one, so both are held.
    const elevated = (roleName: SystemRole, rest: Partial<UserWithRoles> = {}) =>
      factory.createForUser(makeUser({ roles: [shipped(SystemRole.User), shipped(roleName)], ...rest }));

    /** Someone else's note, as loaded whole, with the columns named left out or changed. A fresh object each time: `subject()` tags it. */
    const note = (columns: Record<string, unknown> = {}) =>
      subject(ResourceType.PlayNote, {
        id: 'note-1',
        authorId: AUTHOR,
        platformGameId: 'platform-game-1',
        playId: 'play-1',
        sharing: PlayNoteSharing.Private,
        sideId: null,
        text: 'Section 5 was tricky.',
        ...columns,
      });
    const sharedWithSide = { sharing: PlayNoteSharing.Side, sideId: 'side-1' };
    const sharedLevels = [
      sharedWithSide,
      { sharing: PlayNoteSharing.People },
      { sharing: PlayNoteSharing.Audience },
    ] as const;
    // `withoutColumns` leaves a column out of the row, as a `select` would.
    const withoutColumns = (columns: Record<string, unknown>, ...left: string[]) => {
      const row: Record<string, unknown> = { ...note(columns) };
      for (const column of left) {
        delete row[column];
      }

      return subject(ResourceType.PlayNote, row);
    };

    it.each(ELEVATED)(
      "refuses the %s every action on someone else's private note, and lets them read a shared one",
      (roleName) => {
        const ability = elevated(roleName);

        for (const action of Object.values(Action)) {
          expect({ action, can: ability.can(action, note()) }).toEqual({ action, can: false });
        }

        for (const columns of sharedLevels) {
          expect({ ...columns, reads: ability.can(Action.read, note(columns)) }).toEqual({ ...columns, reads: true });
        }
      },
    );

    // A shared note is for the elevated users to read and take down. Its words
    // stay its author's, and so does who it is shared with.
    it.each(ELEVATED)("lets the %s remove someone else's shared note, and neither edit nor write one", (roleName) => {
      const ability = elevated(roleName);

      for (const columns of sharedLevels) {
        expect({
          ...columns,
          creates: ability.can(Action.create, note(columns)),
          deletes: ability.can(Action.delete, note(columns)),
          edits: ability.can(Action.update, note(columns), 'text'),
          shares: ability.can(Action.update, note(columns), 'sharing'),
          updates: ability.can(Action.update, note(columns)),
        }).toEqual({ ...columns, creates: false, deletes: true, edits: false, shares: false, updates: false });
      }
    });

    it('leaves the Owner their own shared note to write, edit and share', () => {
      const ability = elevated(SystemRole.Owner);
      const own = { authorId: 'user-1', sharing: PlayNoteSharing.People };

      expect(ability.can(Action.create, note(own))).toBe(true);
      expect(ability.can(Action.update, note(own), 'text')).toBe(true);
      expect(ability.can(Action.update, note(own), 'sharing')).toBe(true);
    });

    // Deleting a play or a side leaves `sharing` as it was.
    it.each(ELEVATED)('refuses the %s a shared note whose play or side is gone', (roleName) => {
      const ability = elevated(roleName);

      for (const columns of sharedLevels) {
        expect({ ...columns, reads: ability.can(Action.read, note({ ...columns, playId: null })) }).toEqual({
          ...columns,
          reads: false,
        });
      }

      expect(ability.can(Action.read, note({ ...sharedWithSide, sideId: null }))).toBe(false);
    });

    it.each(ELEVATED)('refuses the %s a note loaded without what the denial reads', (roleName) => {
      const ability = elevated(roleName);

      expect({
        'without sharing': ability.can(Action.read, withoutColumns({}, 'sharing')),
        'without authorId': ability.can(Action.read, withoutColumns({}, 'authorId')),
        'without playId': ability.can(Action.read, withoutColumns({ sharing: PlayNoteSharing.People }, 'playId')),
        'without sideId': ability.can(Action.read, withoutColumns(sharedWithSide, 'sideId')),
        'with no columns': ability.can(Action.read, subject(ResourceType.PlayNote, {})),
        // A level added later is private until it is listed as shared.
        'at a level nobody listed': ability.can(Action.read, note({ sharing: 'Later' })),
      }).toEqual({
        'without sharing': false,
        'without authorId': false,
        'without playId': false,
        'without sideId': false,
        'with no columns': false,
        'at a level nobody listed': false,
      });
    });

    it("leaves the Owner's own private note to them, with its play and without", () => {
      const ability = elevated(SystemRole.Owner);

      expect(ability.can(Action.read, note({ authorId: 'user-1' }))).toBe(true);
      expect(ability.can(Action.read, note({ authorId: 'user-1', playId: null }))).toBe(true);
    });

    it("keeps someone else's private note from a direct permission on the type", () => {
      const ability = factory.createForUser(
        makeUser({
          permissions: [
            makeUserPermission({
              resourceType: ResourceType.PlayNote,
              permission: { id: 'perm-note-direct', action: Action.read, subject: ResourceType.PlayNote },
            }),
          ],
        }),
      );

      expect(ability.can(Action.read, note())).toBe(false);
      // Control: the permission builds its rule, and reads a shared one.
      expect(ability.can(Action.read, note({ sharing: PlayNoteSharing.People }))).toBe(true);
    });

    it("keeps someone else's shared note from a direct permission to write or edit notes", () => {
      const direct = (action: Action) =>
        makeUserPermission({
          resourceType: ResourceType.PlayNote,
          permission: { id: `perm-note-${action}`, action, subject: ResourceType.PlayNote },
        });
      const ability = factory.createForUser(
        makeUser({ permissions: [direct(Action.create), direct(Action.update), direct(Action.delete)] }),
      );
      const shared = { sharing: PlayNoteSharing.People };

      expect(ability.can(Action.create, note(shared))).toBe(false);
      expect(ability.can(Action.update, note(shared), 'text')).toBe(false);
      // Controls: each permission builds its rule, for the holder's own notes, and removal stays.
      expect(ability.can(Action.create, note({ ...shared, authorId: 'user-1' }))).toBe(true);
      expect(ability.can(Action.update, note({ ...shared, authorId: 'user-1' }), 'text')).toBe(true);
      expect(ability.can(Action.delete, note(shared))).toBe(true);
    });

    // The Owner reads every shared note, so it is the key's own half that stops
    // at theirs.
    it("gives an API key its owner's own notes and nobody else's", () => {
      const readOwnNotes = makePermission({
        slug: 'read:play_note:own',
        action: Action.read,
        subject: ResourceType.PlayNote,
        conditions: { authorId: '{{ user.id }}' },
      });
      const readNotes = makePermission({
        slug: 'read:play_note:any',
        action: Action.read,
        subject: ResourceType.PlayNote,
      });
      const keyOwner = makeUser({
        roles: [makeRole(SystemRole.User, [readOwnNotes, readNotes]), shipped(SystemRole.Owner)],
      });
      const readsThrough = (permission: Permission, columns: Record<string, unknown>) =>
        factory
          .createForApiKeyActor(keyOwner, makeApiKey([makeScope(permission)]))
          .map((ability) => ability.can(Action.read, note(columns)));

      expect(readsThrough(readOwnNotes, { authorId: 'user-1' })).toEqual([true, true]);
      expect(readsThrough(readOwnNotes, { sharing: PlayNoteSharing.Audience })).toEqual([true, false]);
      // A key scope no key is offered, on a row written some other way.
      expect(readsThrough(readNotes, { authorId: 'user-1' })).toEqual([true, true]);
      expect(readsThrough(readNotes, { sharing: PlayNoteSharing.Audience })).toEqual([true, false]);
    });

    it('gives a plugin no note, whatever it was granted', () => {
      const ability = factory.createForPlugin({
        plugin: { id: 'plugin-1', slug: 'demo-plugin' },
        unit: { scopeType: 'Server' },
        servable: true,
        corePermissions: [
          catalogPermission('read:public_content'),
          makePermission({ action: Action.read, subject: ResourceType.PlayNote }),
        ],
        ownGrantSlugs: [],
      });

      expect(ability.can(Action.read, ResourceType.PlayNote)).toBe(false);
      expect(ability.can(Action.read, note({ sharing: PlayNoteSharing.Audience }))).toBe(false);
      expect(accessibleBy(ability, Action.read).ofType('PlayNote')).toEqual({ OR: [] });
      // The grant still reads every other type.
      expect(ability.can(Action.read, asEntity('Household', { id: 'hh-1' }))).toBe(true);
    });

    it('leaves every note to the system actor, which works on every type', () => {
      const ability = factory.createForSystem('cascade:user-delete');

      expect(ability.can(Action.read, note())).toBe(true);
      expect(ability.can(Action.delete, note())).toBe(true);
    });
  });

  describe('createDenyAll', () => {
    it('produces a no-rule ability that denies everything', () => {
      const denyAll = factory.createDenyAll();

      expect(denyAll.rules).toHaveLength(0);
      expect(denyAll.can(Action.read, 'Game')).toBe(false);
      expect(denyAll.can(Action.manage, 'all')).toBe(false);
    });
  });

  describe('createForPlugin (#60)', () => {
    const makeSnapshot = (overrides: Partial<PluginGrantSnapshot> = {}): PluginGrantSnapshot => ({
      plugin: { id: 'plugin-1', slug: 'acme.demo-plugin' },
      unit: { scopeType: 'Household', householdId: 'hh-x' },
      servable: true,
      corePermissions: [],
      ownGrantSlugs: [],
      ...overrides,
    });

    describe('serving predicate', () => {
      it('produces a no-rule ability when the unit is not servable, regardless of grants', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({
            servable: false,
            corePermissions: [makePermission({ action: Action.read, subject: 'Game', conditions: null })],
            ownGrantSlugs: ['plugin|acme.demo-plugin|manage:digest'],
          }),
        );

        expect(ability.rules).toHaveLength(0);
        expect(ability.can(Action.read, 'Game')).toBe(false);
      });
    });

    describe('own-namespace grants', () => {
      it('builds a (verb, enveloped subject) rule parsed from the canonical slug', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({ ownGrantSlugs: ['plugin|acme.demo-plugin|manage:digest'] }),
        );

        expect(ability.can(Action.manage, 'plugin|acme.demo-plugin|digest' as Subjects)).toBe(true);
      });

      it('never grants outside the enveloped subject space', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({ ownGrantSlugs: ['plugin|acme.demo-plugin|manage:digest'] }),
        );

        expect(ability.can(Action.manage, 'digest' as Subjects)).toBe(false);
        expect(ability.can(Action.manage, 'Household')).toBe(false);
      });

      it('rejects a grant row whose slug names another plugin’s namespace (corrupted state)', () => {
        const build = () =>
          factory.createForPlugin(makeSnapshot({ ownGrantSlugs: ['plugin|acme.other-plugin|manage:digest'] }));

        expect(build).toThrow(PluginAbilityRenderRejectionError);
        expect(build).toThrow(
          expect.objectContaining({
            reason: 'foreign-namespace-slug',
            permissionSlug: 'plugin|acme.other-plugin|manage:digest',
            pluginSlug: 'acme.demo-plugin',
          }),
        );
      });

      it('rejects an enveloped-but-unparseable slug as the same typed corruption, never a raw RangeError', () => {
        const build = () => factory.createForPlugin(makeSnapshot({ ownGrantSlugs: ['plugin|acme.demo-plugin'] }));

        expect(build).not.toThrow(RangeError);
        expect(build).toThrow(
          expect.objectContaining({ reason: 'malformed-slug', permissionSlug: 'plugin|acme.demo-plugin' }),
        );
      });
    });

    describe('core grants — unit-coordinate rendering', () => {
      const readGameInHousehold = () =>
        makePermission({
          action: Action.read,
          subject: 'Game',
          slug: 'read:game:household-unit',
          conditions: { householdId: '{{ unit.householdId }}' },
        });

      it('renders conditions against the operating unit — household X, not household Y', () => {
        const ability = factory.createForPlugin(makeSnapshot({ corePermissions: [readGameInHousehold()] }));

        // Structural assertion (see #155 note above): the rendered clause is
        // what Prisma evaluates; an in-memory can() on relation-shaped data
        // would be a false signal.
        expect(permissionRules(ability).at(-1)?.conditions).toEqual({ householdId: 'hh-x' });
        expect(stringLeaves(permissionRules(ability).at(-1)?.conditions)).not.toContain('');
      });

      it('exposes plugin identity to templates ({{ plugin.slug }} / {{ plugin.id }})', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({
            corePermissions: [
              makePermission({
                action: Action.read,
                subject: 'Game',
                conditions: { source: '{{ plugin.slug }}' },
              }),
            ],
          }),
        );

        expect(permissionRules(ability).at(-1)?.conditions).toEqual({ source: 'acme.demo-plugin' });
      });

      it('honours inverted core permissions as cannot-rules', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({
            corePermissions: [
              makePermission({ action: Action.read, subject: 'Game', conditions: null }),
              makePermission({ action: Action.read, subject: 'Game', inverted: true, conditions: null }),
            ],
          }),
        );

        expect(ability.can(Action.read, 'Game')).toBe(false);
      });

      it('honours condition-free permissions as type-level rules', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({
            corePermissions: [makePermission({ action: Action.read, subject: 'Game', conditions: null })],
          }),
        );

        expect(ability.can(Action.read, 'Game')).toBe(true);
      });
    });

    describe('the render context the consent rule assumes (#591)', () => {
      // `PLUGIN_UNIT_RENDER_VARIABLES` in @bge/database is the unit-binding
      // rule's statement of what this context supplies. Each candidate is one
      // template variable, which the factory either renders or refuses; the
      // rendered set must equal the map's, so a coordinate dropped or added on
      // one side fails here rather than as consent the ability then refuses.
      // The literals are keyed by the types the context is built from, so a
      // new unit coordinate or plugin field is a compile error until it is
      // a candidate.
      type UnitKey = PluginUnit extends infer U ? (U extends unknown ? keyof U : never) : never;
      const unitVariables: { readonly [K in UnitKey]: `unit.${K}` } = {
        scopeType: 'unit.scopeType',
        householdId: 'unit.householdId',
        userId: 'unit.userId',
      };
      const pluginVariables: { readonly [K in keyof PluginGrantSnapshot['plugin']]: `plugin.${K}` } = {
        id: 'plugin.id',
        slug: 'plugin.slug',
      };
      const candidates = [...Object.values(pluginVariables), ...Object.values(unitVariables)];

      const renderedAt = (unit: PluginUnit) =>
        candidates
          .filter((variable) => {
            const snapshot = makeSnapshot({
              unit,
              corePermissions: [
                makePermission({ action: Action.read, subject: 'Game', conditions: { name: `{{ ${variable} }}` } }),
              ],
            });

            try {
              factory.createForPlugin(snapshot);
              return true;
            } catch (error) {
              if (error instanceof PluginAbilityRenderRejectionError) {
                return false;
              }

              throw error;
            }
          })
          .sort();

      it.each<[PluginUnitGrantScope, PluginUnit]>([
        [PluginGrantScope.Household, { scopeType: 'Household', householdId: 'hh-x' }],
        [PluginGrantScope.User, { scopeType: 'User', userId: 'user-x' }],
      ])('supplies exactly the variables the rule admits at %s scope', (scope, unit) => {
        expect(renderedAt(unit)).toEqual([...PLUGIN_UNIT_RENDER_VARIABLES[scope]].sort());
      });
    });

    describe('fail-loud out-of-context rejection', () => {
      it('rejects the user-centric seed templates — {{ user.id }} is not plugin-grantable', () => {
        const seeded = catalogPermission('read:game');
        const build = () => factory.createForPlugin(makeSnapshot({ corePermissions: [seeded] }));

        expect(build).toThrow(PluginAbilityRenderRejectionError);
        expect(build).toThrow(
          expect.objectContaining({
            reason: 'out-of-context-variable',
            variable: 'user.id',
            permissionSlug: 'read:game',
            unit: { scopeType: 'Household', householdId: 'hh-x' },
          }),
        );
      });

      it('renders the public game read, which names no actor — the game read a plugin can hold', () => {
        const ability = factory.createForPlugin(
          makeSnapshot({ corePermissions: [catalogPermission('read:game:public')] }),
        );

        expect(accessibleBy(ability, Action.read).ofType('Game')).toEqual({
          OR: [{ deletedAt: null, reach: 'Public' }],
        });
      });

      it('rejects {{ unit.householdId }} while operating as a Server unit — the coordinate is absent, not empty', () => {
        const snapshot = makeSnapshot({
          unit: { scopeType: 'Server' },
          corePermissions: [
            makePermission({
              action: Action.read,
              subject: 'Game',
              conditions: { householdId: '{{ unit.householdId }}' },
            }),
          ],
        });

        expect(() => factory.createForPlugin(snapshot)).toThrow(PluginAbilityRenderRejectionError);
      });

      it.each<[string, string, string]>([
        ['a partial token — renders to empty string, never validated by the name walk', '{{> some-partial }}', '>'],
        ['a comment token — renders to empty string', '{{! why is this here }}', '!'],
        ['a delimiter change — reshapes parsing itself', '{{=<% %>=}}<% unit.householdId %>', '='],
      ])(
        'rejects %s as unsupported-token-type, not a phantom out-of-context variable',
        (_label, template, tokenType) => {
          const snapshot = makeSnapshot({
            corePermissions: [
              makePermission({ action: Action.read, subject: 'Game', conditions: { householdId: template } }),
            ],
          });

          expect(() => factory.createForPlugin(snapshot)).toThrow(PluginAbilityRenderRejectionError);
          expect(() => factory.createForPlugin(snapshot)).toThrow(
            expect.objectContaining({ reason: 'unsupported-token-type', tokenType }),
          );
        },
      );

      it('rejects prototype-chain paths — `in`-style lookup would admit {{ unit.constructor }}', () => {
        const snapshot = makeSnapshot({
          corePermissions: [
            makePermission({ action: Action.read, subject: 'Game', conditions: { x: '{{ unit.constructor }}' } }),
          ],
        });

        expect(() => factory.createForPlugin(snapshot)).toThrow(PluginAbilityRenderRejectionError);
      });

      it('rejects non-leaf resolutions — {{ unit }} would render [object Object] into the clause', () => {
        const snapshot = makeSnapshot({
          corePermissions: [makePermission({ action: Action.read, subject: 'Game', conditions: { x: '{{ unit }}' } })],
        });

        expect(() => factory.createForPlugin(snapshot)).toThrow(
          expect.objectContaining({ reason: 'out-of-context-variable', variable: 'unit' }),
        );
      });

      it('rejects a template that does not parse (unclosed tag) as a typed rejection, never Mustache’s raw Error', () => {
        const snapshot = makeSnapshot({
          corePermissions: [
            makePermission({
              action: Action.read,
              subject: 'Game',
              slug: 'read:game:broken',
              conditions: { householdId: '{{ unit.householdId' },
            }),
          ],
        });
        const build = () => factory.createForPlugin(snapshot);

        expect(build).toThrow(
          expect.objectContaining({ reason: 'malformed-template', permissionSlug: 'read:game:broken' }),
        );
      });

      it('rejects section variables outside the context, not only interpolations', () => {
        const snapshot = makeSnapshot({
          corePermissions: [
            makePermission({
              action: Action.read,
              subject: 'Game',
              conditions: { flag: '{{#user}}{{ user.id }}{{/user}}' },
            }),
          ],
        });

        expect(() => factory.createForPlugin(snapshot)).toThrow(PluginAbilityRenderRejectionError);
      });

      it('never renders a malformed clause — no empty string leaves can reach the rule set', () => {
        // The user ability path accepts silent out-of-context rendering; the
        // plugin path must never produce the `{ userId: '' }` shape at all.
        const ability = factory.createForPlugin(
          makeSnapshot({
            corePermissions: [
              makePermission({
                action: Action.read,
                subject: 'Game',
                conditions: { householdId: '{{ unit.householdId }}', via: '{{ unit.scopeType }}' },
              }),
            ],
          }),
        );

        for (const rule of ability.rules) {
          expect(stringLeaves(rule.conditions)).not.toContain('');
        }
      });
    });
  });
});

/**
 * A key scope over `permission`, as the key's graph loader reads it. The
 * owner's graph holds the same row (same id) where the owner holds it, which
 * is how the factory finds the contexts to render it in (#266).
 */
function makeScope(permission: Permission, resourceId: string | null = null): ApiKeyScopeWithPermission {
  const { id, action, subject, conditions, fields, inverted } = permission;

  return {
    id: `scope-${Math.random()}`,
    apiKeyId: 'key-1',
    permissionId: id,
    resourceType: subject as ApiKeyScopeWithPermission['resourceType'], // ResourceType enum value when real
    resourceId,
    createdAt: new Date(),
    permission: { id, action, subject, conditions, fields, inverted },
  };
}

/** The owner's direct permission over `permission`, the same row a key scope names. */
function grantOf(
  permission: Permission,
  overrides: Partial<Omit<UserPermissionWithPermission, 'permission'>> = {},
): UserPermissionWithPermission {
  const { id, action, subject, conditions, fields, inverted, slug, riskLevel, retiredAt } = permission;

  return makeUserPermission({
    ...overrides,
    permission: { id, action, subject, conditions, fields, inverted, slug, riskLevel, retiredAt },
  });
}

/**
 * The rules an ability builds from permissions, without the factory's own
 * denials, which every user, plugin and API key ability carries: of the
 * attendance-only types (#1543), and of play notes, other people's or all of
 * them, whatever the action (#2011). A test that counts an ability's rules, or reads one by its
 * place, means these.
 */
function permissionRules(ability: AppAbility): AppAbility['rules'] {
  return ability.rules.filter(
    ({ action, subject: type, inverted, conditions }) =>
      !(
        inverted &&
        typeof type === 'string' &&
        (type === ResourceType.PlayNote || (action === Action.manage && isAttendanceOnly(type) && !conditions))
      ),
  );
}

function makeApiKey(scopes: ApiKeyScopeWithPermission[] = []): ApikeyWithScopes {
  return {
    id: 'key-1',
    key: 'bge_test_key',
    referenceId: 'user-1',
    configId: 'config-1',
    permissions: 'manage',
    name: 'Test Key',
    start: null,
    prefix: null,
    enabled: true,
    refillInterval: null,
    refillAmount: null,
    lastRefillAt: null,
    rateLimitEnabled: true,
    rateLimitTimeWindow: 86400000,
    rateLimitMax: 10,
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    scopes,
  };
}

/**
 * Builds an in-memory subject whose `constructor.name` is `type`. `createForUser`
 * builds with a constructor-name `detectSubjectType`, which replaces CASL's default
 * and therefore bypasses the `subject()` tag — so instance-level `can()` checks must
 * carry the type on the constructor, exactly as a real entity would.
 */
function asEntity(type: string, props: Record<string, unknown>): Subjects {
  const Ctor = { [type]: class {} }[type];
  return Object.assign(new Ctor(), props) as unknown as Subjects;
}

function makeUser(overrides: Partial<UserWithRoles> = {}): UserWithRoles {
  return {
    id: 'user-1',
    roles: [],
    householdMember: [],
    eventsAttended: [],
    permissions: [],
    ...overrides,
  };
}

function makePermission(overrides: Partial<Permission> = {}): Permission {
  return {
    id: `perm-${Math.random()}`,
    action: Action.read,
    subject: 'Household',
    fields: [],
    conditions: {},
    inverted: false,
    riskLevel: RiskLevel.Low,
    reason: null,
    slug: `slug-${Math.random()}`,
    managedBy: PermissionOwner.System,
    retiredAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeRole(name: string, permissions: Permission[]): RoleWithPermissions {
  return {
    role: {
      name,
      permissions: permissions.map((permission) => ({ permission })),
    },
  };
}

function makeUserPermission(
  overrides: Partial<Omit<UserPermissionWithPermission, 'permission'>> & {
    permission?: Partial<UserPermissionWithPermission['permission']>;
  } = {},
): UserPermissionWithPermission {
  const { permission, ...rest } = overrides;
  return {
    inverted: null,
    resourceType: ResourceType.Household,
    resourceId: null,
    expiresAt: null,
    permission: {
      id: 'perm-direct',
      action: Action.read,
      subject: 'Household',
      conditions: {},
      fields: [],
      inverted: false,
      slug: 'read:household:direct',
      riskLevel: RiskLevel.Low,
      retiredAt: null,
      ...permission,
    },
    ...rest,
  };
}
