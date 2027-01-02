import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { Action, ResourceType } from '@bge/database';
import type { ExtractSubjectType, SubjectRawRule } from '@casl/ability';
import type { PrismaQuery } from '@casl/prisma';
import { createPrismaAbility } from '@casl/prisma';
import { ForbiddenException, InternalServerErrorException, Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { AbilityFactory } from './ability.factory';
import { AbilityService } from './ability.service';
import { AbilityContextNotPrimedError } from './errors/ability-context-not-primed.error';
import { PluginAbilityRenderRejectionError } from './errors/plugin-ability-render-rejection.error';
import type { ApikeyWithScopes, AppAbility, PluginGrantSnapshot, Subjects, UserWithRoles } from './interfaces';
import { PermissionsService } from './permissions.service';
import { AbilityContextInternalService } from './services/ability-context-internal.service';

describe('AbilityService', () => {
  let service: AbilityService;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor'>>;
  let abilityContext: jest.Mocked<Pick<AbilityContextInternalService, 'prime' | 'peek'>>;
  let permissionsService: jest.Mocked<
    Pick<
      PermissionsService,
      | 'getUserRoleGraph'
      | 'loadUserRoleGraphWithin'
      | 'loadUserRoleGraphs'
      | 'getApiKeyScopeGraph'
      | 'getPluginGrantSnapshot'
    >
  >;
  let abilityFactory: jest.Mocked<
    Pick<
      AbilityFactory,
      'createForUser' | 'createForApiKeyActor' | 'createForSystem' | 'createForPlugin' | 'createDenyAll'
    >
  >;

  const ability = (rules: SubjectRawRule<Action, ExtractSubjectType<Subjects>, PrismaQuery>[]): AppAbility =>
    createPrismaAbility(rules) as AppAbility;

  beforeEach(async () => {
    auditContext = { getActor: jest.fn() };
    abilityContext = { prime: jest.fn(), peek: jest.fn() };
    permissionsService = {
      getUserRoleGraph: jest.fn(),
      loadUserRoleGraphWithin: jest.fn(),
      loadUserRoleGraphs: jest.fn(),
      getApiKeyScopeGraph: jest.fn(),
      getPluginGrantSnapshot: jest.fn(),
    };
    abilityFactory = {
      createForUser: jest.fn(),
      createForApiKeyActor: jest.fn(),
      createForSystem: jest.fn(),
      createForPlugin: jest.fn(),
      createDenyAll: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AbilityService,
        { provide: AuditContextService, useValue: auditContext },
        { provide: AbilityContextInternalService, useValue: abilityContext },
        { provide: PermissionsService, useValue: permissionsService },
        { provide: AbilityFactory, useValue: abilityFactory },
      ],
    }).compile();

    service = module.get(AbilityService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('getActingApiKeyId (#723)', () => {
    it('names the acting key for an API key actor, and no key for any other', () => {
      const actors: [Actor | null, string | null][] = [
        [{ kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }, 'key-1'],
        [{ kind: 'user', userId: 'user-1' }, null],
        [{ kind: 'system', reason: 'test' }, null],
        [null, null],
      ];

      for (const [actor, expected] of actors) {
        auditContext.getActor.mockReturnValue(actor);

        expect(service.getActingApiKeyId()).toBe(expected);
      }
    });
  });

  describe('getCurrentAbilities', () => {
    it('returns the primed ability array', () => {
      const primed = [ability([])];
      abilityContext.peek.mockReturnValue(primed);

      expect(service.getCurrentAbilities()).toBe(primed);
    });

    it('throws a plain Error (not ForbiddenException) when nothing is primed', () => {
      abilityContext.peek.mockReturnValue(null);

      expect(() => service.getCurrentAbilities()).toThrow('No abilities are present in the current context');
      expect(() => service.getCurrentAbilities()).not.toThrow(ForbiddenException);
    });

    it('returns an empty array when primed empty (authenticated, no abilities)', () => {
      abilityContext.peek.mockReturnValue([]);

      expect(service.getCurrentAbilities()).toEqual([]);
    });
  });

  describe('getCurrentAccess (#757)', () => {
    it('answers each named resource type once, in the order named (#757)', () => {
      abilityContext.peek.mockReturnValue([ability([{ action: Action.read, subject: 'all' }])]);

      const access = service.getCurrentAccess([ResourceType.DataGateway, ResourceType.Game, ResourceType.DataGateway]);

      expect(Object.keys(access)).toEqual([ResourceType.DataGateway, ResourceType.Game]);
      expect(access[ResourceType.DataGateway]).toEqual({
        create: 'none',
        read: 'all',
        update: 'none',
        delete: 'none',
        manage: 'none',
      });
    });

    it('answers none everywhere for an actor with no abilities, rather than throwing (#757)', () => {
      abilityContext.peek.mockReturnValue([]);

      expect(service.getCurrentAccess([ResourceType.DataGateway])[ResourceType.DataGateway]).toEqual({
        create: 'none',
        read: 'none',
        update: 'none',
        delete: 'none',
        manage: 'none',
      });
    });

    it('logs an action whose permissions the matcher cannot read and answers it none, keeping the rest (#757)', () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      abilityContext.peek.mockReturnValue([
        ability([
          { action: Action.read, subject: 'all' },
          { action: Action.read, subject: 'Game', conditions: { tags: ['x'] } as never, inverted: true },
        ]),
      ]);

      const access = service.getCurrentAccess([ResourceType.Game, ResourceType.DataGateway]);

      expect(access[ResourceType.Game]?.read).toBe('none');
      expect(access[ResourceType.DataGateway]?.read).toBe('all');
      expect(logError).toHaveBeenCalledWith(
        expect.stringMatching(/^Failed to answer 'read' access for Game; answering none: .+/),
        expect.stringMatching(/\n\s*at /),
      );
      logError.mockRestore();
    });

    it('throws when nothing was primed, as getCurrentAbilities does (#757)', () => {
      abilityContext.peek.mockReturnValue(null);

      expect(() => service.getCurrentAccess([ResourceType.DataGateway])).toThrow(AbilityContextNotPrimedError);
    });
  });

  describe('getResourceConditionsForAbilities', () => {
    it('produces one permissive clause per ability that grants the action', () => {
      const abilities = [ability([{ action: Action.read, subject: 'Household' }])];

      const conditions = service.getResourceConditionsForAbilities(abilities, ResourceType.Household, Action.read);

      expect(conditions).toEqual([{}]);
    });

    it('does NOT default the action to read — a read-only ability denies delete', () => {
      const abilities = [ability([{ action: Action.read, subject: 'Household' }])];

      const conditions = service.getResourceConditionsForAbilities(abilities, ResourceType.Household, Action.delete);

      // deny-all clause, not a permissive {} — proves the action was honoured
      expect(conditions).toEqual([{ OR: [] }]);
    });

    it('preserves each ability as its own clause — the key restriction is not collapsed into the owner grant', () => {
      // Owner grants Household unconditionally; the key is pinned to one id. The
      // two abilities must map to two DISTINCT clauses so the caller's AND
      // intersects down to the floor (the key's id), never a permissive match-all.
      const owner = ability([{ action: Action.read, subject: 'Household' }]);
      const key = ability([{ action: Action.read, subject: 'Household', conditions: { id: 'hh-1' } }]);

      const conditions = service.getResourceConditionsForAbilities([owner, key], ResourceType.Household, Action.read);

      expect(conditions).toHaveLength(2);
      expect(conditions[0]).toEqual({}); // owner: unconditional → permissive clause
      expect(conditions[1]).not.toEqual({}); // key: restricted, NOT match-all
      expect(JSON.stringify(conditions[1])).toContain('hh-1');
    });

    it('throws ForbiddenException on an empty ability array (prevents AND: [])', () => {
      expect(() => service.getResourceConditionsForAbilities([], ResourceType.Household, Action.read)).toThrow(
        ForbiddenException,
      );
    });

    describe('with a field', () => {
      const IDENTITY_COLUMNS = ['id', 'slug'];

      // A rule pinned to one plugin passes a check on installedAt, and an
      // identity-column grant beside it does not. Built from both, the clause
      // is `{}`: the identity grant here carries no conditions, so it reads
      // every row.
      it('builds the clause only from the rules that read the field', () => {
        const key = ability([
          { action: Action.read, subject: 'Plugin', conditions: { id: 'p-1' } },
          { action: Action.read, subject: 'Plugin', fields: IDENTITY_COLUMNS },
        ]);

        expect(service.getResourceConditionsForAbilities([key], ResourceType.Plugin, Action.read)).toEqual([{}]);
        expect(
          service.getResourceConditionsForAbilities([key], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{ OR: [{ id: 'p-1' }] }]);
      });

      it("drops a user's conditioned identity grant from the clause too", () => {
        const user = ability([
          { action: Action.read, subject: 'Plugin', fields: IDENTITY_COLUMNS, conditions: { uninstalledAt: null } },
          { action: Action.read, subject: 'Plugin', conditions: { id: 'p-1' } },
        ]);

        expect(
          service.getResourceConditionsForAbilities([user], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{ OR: [{ id: 'p-1' }] }]);
      });

      it('denies every row to an ability whose only rule leaves the field out', () => {
        const user = ability([
          { action: Action.read, subject: 'Plugin', fields: IDENTITY_COLUMNS, conditions: { uninstalledAt: null } },
        ]);

        expect(
          service.getResourceConditionsForAbilities([user], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{ OR: [] }]);
      });

      it('keeps a wildcard permissive', () => {
        const staff = ability([{ action: Action.manage, subject: 'all' }]);

        expect(
          service.getResourceConditionsForAbilities([staff], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{}]);
      });

      // The rules are rebuilt in their original order, so a denial defined
      // after an allow still wins.
      it('keeps a denial that binds no field', () => {
        const denied = ability([
          { action: Action.read, subject: 'Plugin' },
          { action: Action.read, subject: 'Plugin', conditions: { id: 'p-2' }, inverted: true },
        ]);

        expect(
          service.getResourceConditionsForAbilities([denied], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{ AND: [{ NOT: { id: 'p-2' } }] }]);
      });

      // A conditioned denial of the column leaves the check on it passing, so
      // the clause is all that keeps its rows out.
      it('keeps a denial bound to the field', () => {
        const denied = ability([
          { action: Action.read, subject: 'Plugin' },
          {
            action: Action.read,
            subject: 'Plugin',
            fields: ['installedAt'],
            conditions: { id: 'p-2' },
            inverted: true,
          },
        ]);

        expect(
          service.getResourceConditionsForAbilities([denied], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{ AND: [{ NOT: { id: 'p-2' } }] }]);
      });

      it('ignores a denial bound to other fields', () => {
        const denied = ability([
          { action: Action.read, subject: 'Plugin' },
          {
            action: Action.read,
            subject: 'Plugin',
            fields: IDENTITY_COLUMNS,
            conditions: { id: 'p-2' },
            inverted: true,
          },
        ]);

        expect(
          service.getResourceConditionsForAbilities([denied], ResourceType.Plugin, Action.read, 'installedAt'),
        ).toEqual([{}]);
      });
    });
  });

  describe('getCurrentResourceConditions', () => {
    it('is equivalent to getResourceConditionsForAbilities for the primed actor', () => {
      const abilities = [ability([{ action: Action.read, subject: 'Household' }])];
      abilityContext.peek.mockReturnValue(abilities);

      const current = service.getCurrentResourceConditions(ResourceType.Household, Action.read);
      const explicit = service.getResourceConditionsForAbilities(abilities, ResourceType.Household, Action.read);

      expect(current).toEqual(explicit);
    });

    it('passes a field through to the primed abilities', () => {
      const abilities = [
        ability([
          { action: Action.read, subject: 'Plugin', conditions: { id: 'p-1' } },
          { action: Action.read, subject: 'Plugin', fields: ['id'] },
        ]),
      ];
      abilityContext.peek.mockReturnValue(abilities);

      expect(service.getCurrentResourceConditions(ResourceType.Plugin, Action.read, 'installedAt')).toEqual([
        { OR: [{ id: 'p-1' }] },
      ]);
    });

    it('throws ForbiddenException when the primed array is empty', () => {
      abilityContext.peek.mockReturnValue([]);

      expect(() => service.getCurrentResourceConditions(ResourceType.Household, Action.read)).toThrow(
        ForbiddenException,
      );
    });

    describe('primeCurrentActor', () => {
      it('resolves and primes abilities for a user actor', async () => {
        const userAbility = ability([]);
        auditContext.getActor.mockReturnValue({ kind: 'user', userId: 'user-1' });
        permissionsService.getUserRoleGraph.mockResolvedValue({ id: 'user-1' } as UserWithRoles);
        abilityFactory.createForUser.mockReturnValue(userAbility);

        await service.primeCurrentActor();

        expect(abilityContext.prime).toHaveBeenCalledWith([userAbility]);
      });

      it('primes [] for an unauthenticated request without resolving', async () => {
        auditContext.getActor.mockReturnValue(null);

        await service.primeCurrentActor();

        expect(permissionsService.getUserRoleGraph).not.toHaveBeenCalled();
        expect(abilityContext.prime).toHaveBeenCalledWith([]);
      });

      it('resolves and primes an anonymous actor through its own row, exactly as a user (#484)', async () => {
        const anonymousAbility = ability([]);
        auditContext.getActor.mockReturnValue({ kind: 'anonymous', userId: 'anon-1' });
        permissionsService.getUserRoleGraph.mockResolvedValue({ id: 'anon-1' } as UserWithRoles);
        abilityFactory.createForUser.mockReturnValue(anonymousAbility);

        await service.primeCurrentActor();

        expect(permissionsService.getUserRoleGraph).toHaveBeenCalledWith('anon-1');
        expect(abilityContext.prime).toHaveBeenCalledWith([anonymousAbility]);
      });

      it('primes [] for an actor kind with no ability surface (external) without resolving', async () => {
        auditContext.getActor.mockReturnValue({ kind: 'external', system: 'igdb-gateway', identifier: 'svc-1' });

        await service.primeCurrentActor();

        expect(permissionsService.getUserRoleGraph).not.toHaveBeenCalled();
        expect(abilityContext.prime).toHaveBeenCalledWith([]);
      });

      it('resolves and primes the single-element plugin ability — plugin is a resolvable kind now (#60)', async () => {
        const pluginAbility = ability([]);
        auditContext.getActor.mockReturnValue({
          kind: 'plugin',
          pluginId: 'plugin-1',
          unit: { scopeType: 'Server' },
          trigger: { kind: 'system', reason: 'boot' },
        });
        permissionsService.getPluginGrantSnapshot.mockResolvedValue({
          plugin: { id: 'plugin-1', slug: 'acme.demo-plugin' },
          unit: { scopeType: 'Server' },
          servable: true,
          corePermissions: [],
          ownGrantSlugs: [],
        });
        abilityFactory.createForPlugin.mockReturnValue(pluginAbility);

        await service.primeCurrentActor();

        expect(abilityContext.prime).toHaveBeenCalledWith([pluginAbility]);
      });

      it('propagates a resolution failure and does not prime (revoked api key)', async () => {
        auditContext.getActor.mockReturnValue({ kind: 'apiKey', apiKeyId: 'gone', userId: 'u' });
        permissionsService.getUserRoleGraph.mockResolvedValue({ id: 'u' } as UserWithRoles);
        abilityFactory.createForUser.mockReturnValue(ability([]));
        permissionsService.getApiKeyScopeGraph.mockResolvedValue(null);

        await expect(service.primeCurrentActor()).rejects.toThrow(ForbiddenException);
        expect(abilityContext.prime).not.toHaveBeenCalled();
      });
    });
  });

  describe('resolveAbilitiesForActor', () => {
    it('user → [userAbility]', async () => {
      const graph = { id: 'user-1' } as UserWithRoles;
      const userAbility = ability([]);
      permissionsService.getUserRoleGraph.mockResolvedValue(graph);
      abilityFactory.createForUser.mockReturnValue(userAbility);

      const actor: Actor = { kind: 'user', userId: 'user-1' };
      const result = await service.resolveAbilitiesForActor(actor);

      expect(permissionsService.getUserRoleGraph).toHaveBeenCalledWith('user-1');
      expect(abilityFactory.createForUser).toHaveBeenCalledWith(graph);
      expect(result).toEqual([userAbility]);
    });

    // The factory pairs them, as it does for a webhook subscription made
    // through the key (#723), so the two can't drift apart. Both halves come
    // from the one owner graph: the key's scopes render where its owner
    // holds them (#266).
    it('resolves an apiKey actor from one owner-graph load (#266)', async () => {
      const ownerAbility = ability([{ action: Action.read, subject: 'Household' }]);
      const keyAbility = ability([{ action: Action.read, subject: 'Event' }]);
      const ownerGraph = { id: 'owner-1' } as UserWithRoles;
      const keyGraph = { id: 'key-1' } as ApikeyWithScopes;
      permissionsService.getUserRoleGraph.mockResolvedValue(ownerGraph);
      permissionsService.getApiKeyScopeGraph.mockResolvedValue(keyGraph);
      abilityFactory.createForApiKeyActor.mockReturnValue([ownerAbility, keyAbility]);

      const actor: Actor = { kind: 'apiKey', apiKeyId: 'key-1', userId: 'owner-1' };
      const result = await service.resolveAbilitiesForActor(actor);

      expect(permissionsService.getUserRoleGraph).toHaveBeenCalledTimes(1);
      expect(permissionsService.getUserRoleGraph).toHaveBeenCalledWith('owner-1');
      expect(permissionsService.getApiKeyScopeGraph).toHaveBeenCalledWith('key-1');
      expect(abilityFactory.createForApiKeyActor).toHaveBeenCalledWith(ownerGraph, keyGraph);
      expect(abilityFactory.createForUser).not.toHaveBeenCalled();
      expect(result).toEqual([ownerAbility, keyAbility]);
    });

    // A deleted owner has no graph; the factory turns that into a deny-all key.
    it('passes a missing owner graph to the factory as null (#266)', async () => {
      const keyGraph = { id: 'key-1' } as ApikeyWithScopes;
      permissionsService.getUserRoleGraph.mockResolvedValue(null);
      permissionsService.getApiKeyScopeGraph.mockResolvedValue(keyGraph);
      abilityFactory.createForApiKeyActor.mockReturnValue([ability([]), ability([])]);

      await service.resolveAbilitiesForActor({ kind: 'apiKey', apiKeyId: 'key-1', userId: 'gone' });

      expect(abilityFactory.createForApiKeyActor).toHaveBeenCalledWith(null, keyGraph);
    });

    it('apiKey → ForbiddenException when the key cannot be loaded (revoked)', async () => {
      permissionsService.getUserRoleGraph.mockResolvedValue({ id: 'owner-1' } as UserWithRoles);
      permissionsService.getApiKeyScopeGraph.mockResolvedValue(null);

      const actor: Actor = { kind: 'apiKey', apiKeyId: 'gone', userId: 'owner-1' };

      await expect(service.resolveAbilitiesForActor(actor)).rejects.toThrow(ForbiddenException);
    });

    it('system → [systemAbility], passing reason to the factory', async () => {
      const systemAbility = ability([{ action: Action.manage, subject: 'all' }]);
      abilityFactory.createForSystem.mockReturnValue(systemAbility);

      const actor: Actor = { kind: 'system', reason: 'cron:occurrence-cleanup' };
      const result = await service.resolveAbilitiesForActor(actor);

      expect(abilityFactory.createForSystem).toHaveBeenCalledWith('cron:occurrence-cleanup');
      expect(result).toEqual([systemAbility]);
    });

    it('anonymous → [userAbility] built from the anonymous user’s own row graph (#484)', async () => {
      // Through the row, not a lookup by role name: a guest's event rights live
      // on its attendee row, and only the row's graph carries them. What keeps
      // this safe is what provisioning writes there — `AnonymousUser`, never
      // `User` — not anything this branch leaves out.
      const graph = { id: 'anon-1' } as UserWithRoles;
      const anonymousAbility = ability([]);
      permissionsService.getUserRoleGraph.mockResolvedValue(graph);
      abilityFactory.createForUser.mockReturnValue(anonymousAbility);

      const actor: Actor = { kind: 'anonymous', userId: 'anon-1' };
      const result = await service.resolveAbilitiesForActor(actor);

      expect(permissionsService.getUserRoleGraph).toHaveBeenCalledWith('anon-1');
      expect(abilityFactory.createForUser).toHaveBeenCalledWith(graph);
      expect(result).toEqual([anonymousAbility]);
    });

    it('external → throws (audit-only, no query surface)', async () => {
      const actor: Actor = { kind: 'external', system: 'igdb-gateway', identifier: 'svc-1' };

      await expect(service.resolveAbilitiesForActor(actor)).rejects.toThrow(/no ability surface/i);
    });

    describe('plugin (#60)', () => {
      const pluginActor: Actor = {
        kind: 'plugin',
        pluginId: 'plugin-1',
        unit: { scopeType: 'Household', householdId: 'hh-1' },
        trigger: { kind: 'user', userId: 'user-1' },
      };

      const snapshot = (overrides: Partial<PluginGrantSnapshot> = {}): PluginGrantSnapshot => ({
        plugin: { id: 'plugin-1', slug: 'acme.demo-plugin' },
        unit: { scopeType: 'Household', householdId: 'hh-1' },
        servable: true,
        corePermissions: [],
        ownGrantSlugs: [],
        ...overrides,
      });

      it('plugin → single-element [pluginAbility], never intersected with the trigger', async () => {
        const pluginAbility = ability([]);
        const snap = snapshot();
        permissionsService.getPluginGrantSnapshot.mockResolvedValue(snap);
        abilityFactory.createForPlugin.mockReturnValue(pluginAbility);

        const result = await service.resolveAbilitiesForActor(pluginActor);

        expect(permissionsService.getPluginGrantSnapshot).toHaveBeenCalledWith('plugin-1', {
          scopeType: 'Household',
          householdId: 'hh-1',
        });
        expect(abilityFactory.createForPlugin).toHaveBeenCalledWith(snap);
        // The trigger's user graph is never consulted — no intersection.
        expect(permissionsService.getUserRoleGraph).not.toHaveBeenCalled();
        expect(result).toEqual([pluginAbility]);
      });

      it('plugin with no Plugin row → single deny-all ability (quiet denial), never []', async () => {
        permissionsService.getPluginGrantSnapshot.mockResolvedValue(null);
        const emptyAbility = ability([]);
        abilityFactory.createDenyAll.mockReturnValue(emptyAbility);

        const result = await service.resolveAbilitiesForActor(pluginActor);

        expect(abilityFactory.createDenyAll).toHaveBeenCalledTimes(1);
        expect(abilityFactory.createForPlugin).not.toHaveBeenCalled();
        expect(result).toEqual([emptyAbility]);
      });

      it('plugin render rejection → ForbiddenException (the loud path), original error not leaked', async () => {
        permissionsService.getPluginGrantSnapshot.mockResolvedValue(snapshot());
        abilityFactory.createForPlugin.mockImplementation(() => {
          throw new PluginAbilityRenderRejectionError({
            reason: 'out-of-context-variable',
            pluginId: 'plugin-1',
            pluginSlug: 'acme.demo-plugin',
            permissionSlug: 'read:household',
            variable: 'user.id',
            unit: { scopeType: 'Household', householdId: 'hh-1' },
          });
        });

        await expect(service.resolveAbilitiesForActor(pluginActor)).rejects.toThrow(ForbiddenException);
      });

      it('plugin unexpected factory error → propagates unchanged (not swallowed into a 403)', async () => {
        permissionsService.getPluginGrantSnapshot.mockResolvedValue(snapshot());
        abilityFactory.createForPlugin.mockImplementation(() => {
          throw new RangeError('corrupted slug');
        });

        await expect(service.resolveAbilitiesForActor(pluginActor)).rejects.toThrow(RangeError);
      });
    });
  });

  describe('getTriggeringUserAbility', () => {
    it('returns the owner ability (index 0) for an apiKey actor', () => {
      const owner = ability([{ action: Action.read, subject: 'Household' }]);
      const key = ability([{ action: Action.read, subject: 'Event' }]);
      auditContext.getActor.mockReturnValue({ kind: 'apiKey', apiKeyId: 'k', userId: 'u' });
      abilityContext.peek.mockReturnValue([owner, key]);

      expect(service.getTriggeringUserAbility()).toBe(owner);
    });

    it('returns null for a user actor (the principal, not a delegation)', () => {
      auditContext.getActor.mockReturnValue({ kind: 'user', userId: 'u' });
      abilityContext.peek.mockReturnValue([ability([])]);

      expect(service.getTriggeringUserAbility()).toBeNull();
    });

    it('returns null for a system actor', () => {
      auditContext.getActor.mockReturnValue({ kind: 'system', reason: 'cron' });
      abilityContext.peek.mockReturnValue([ability([{ action: Action.manage, subject: 'all' }])]);

      expect(service.getTriggeringUserAbility()).toBeNull();
    });

    it('returns null when there is no actor', () => {
      auditContext.getActor.mockReturnValue(null);

      expect(service.getTriggeringUserAbility()).toBeNull();
    });
  });

  describe('assertCurrentActorCan', () => {
    // The type-level check a route's `@CheckPolicies` runs answers true the
    // moment ANY rule for the (action, subject) pair exists, conditions
    // unread. A create has no row for a query filter to bind those conditions
    // to, so the service has to ask about the instance it is about to write.
    const boundToEvent = () =>
      ability([{ action: Action.create, subject: 'EventOccurrence', conditions: { eventId: 'ev-1' } }]);

    it('the type-level check passes on a conditioned grant whatever the instance — the gap this closes', () => {
      expect(boundToEvent().can(Action.create, ResourceType.EventOccurrence)).toBe(true);
    });

    it('allows an instance the conditions match', () => {
      abilityContext.peek.mockReturnValue([boundToEvent()]);

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, { eventId: 'ev-1' }),
      ).not.toThrow();
    });

    it('throws ForbiddenException on an instance the conditions do not match', () => {
      abilityContext.peek.mockReturnValue([boundToEvent()]);

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, { eventId: 'ev-2' }),
      ).toThrow(ForbiddenException);
    });

    it('evaluates a relation traversal against the related row nested on the instance', () => {
      abilityContext.peek.mockReturnValue([
        ability([
          {
            action: Action.create,
            subject: 'EventOccurrence',
            conditions: { event: { is: { householdId: 'hh-1' } } },
          },
        ]),
      ]);
      const inHousehold = { eventId: 'ev-9', event: { householdId: 'hh-1' } };
      const noHousehold = { eventId: 'ev-9', event: { householdId: null } };

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, inHousehold),
      ).not.toThrow();
      expect(() => service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, noHousehold)).toThrow(
        ForbiddenException,
      );
    });

    it('requires EVERY primed ability to allow the instance — the key clamps its owner', () => {
      const owner = ability([{ action: Action.create, subject: 'EventOccurrence' }]);
      abilityContext.peek.mockReturnValue([owner, boundToEvent()]);

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, { eventId: 'ev-2' }),
      ).toThrow(ForbiddenException);
    });

    it('throws ForbiddenException when the primed array is empty, never a vacuous pass', () => {
      abilityContext.peek.mockReturnValue([]);

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, { eventId: 'ev-1' }),
      ).toThrow(ForbiddenException);
    });

    it('treats a condition the matcher cannot evaluate as a denial, not a 500', () => {
      // `{ relation: { field } }` is a valid Prisma filter, but the in-memory
      // matcher accepts only the operator form (`is`) and throws on it. The
      // catalog writes traversals in the operator form; this is the backstop.
      abilityContext.peek.mockReturnValue([
        ability([
          { action: Action.create, subject: 'EventOccurrence', conditions: { event: { householdId: 'hh-1' } } },
        ]),
      ]);

      expect(() =>
        service.assertCurrentActorCan(Action.create, ResourceType.EventOccurrence, { event: { householdId: 'hh-1' } }),
      ).toThrow(ForbiddenException);
    });

    describe('naming a field', () => {
      // Two permissions on the same action and resource type, told apart only
      // by the column each may change: approving an invite and revoking one (#166).
      const boundToColumn = (column: 'approvedById' | 'status') =>
        ability([{ action: Action.update, subject: 'Invite', fields: [column], conditions: { householdId: 'hh-1' } }]);

      it('allows the field the permission names', () => {
        abilityContext.peek.mockReturnValue([boundToColumn('approvedById')]);

        expect(() =>
          service.assertCurrentActorCan(Action.update, ResourceType.Invite, { householdId: 'hh-1' }, 'approvedById'),
        ).not.toThrow();
      });

      it('refuses a field the permission does not name', () => {
        abilityContext.peek.mockReturnValue([boundToColumn('approvedById')]);

        expect(() =>
          service.assertCurrentActorCan(Action.update, ResourceType.Invite, { householdId: 'hh-1' }, 'status'),
        ).toThrow(ForbiddenException);
      });

      it('still reads the conditions', () => {
        abilityContext.peek.mockReturnValue([boundToColumn('status')]);

        expect(() =>
          service.assertCurrentActorCan(Action.update, ResourceType.Invite, { householdId: 'hh-2' }, 'status'),
        ).toThrow(ForbiddenException);
      });

      it('passes either permission when no field is named — why a check must name the one it changes', () => {
        abilityContext.peek.mockReturnValue([boundToColumn('approvedById')]);

        expect(() =>
          service.assertCurrentActorCan(Action.update, ResourceType.Invite, { householdId: 'hh-1' }),
        ).not.toThrow();
      });
    });
  });

  describe('currentActorCan', () => {
    const boundToHousehold = () =>
      ability([{ action: Action.create, subject: 'Invite', conditions: { householdId: 'hh-1' } }]);

    it('answers the instance question without throwing', () => {
      abilityContext.peek.mockReturnValue([boundToHousehold()]);

      expect(service.currentActorCan(Action.create, ResourceType.Invite, { householdId: 'hh-1' })).toBe(true);
      expect(service.currentActorCan(Action.create, ResourceType.Invite, { householdId: 'hh-2' })).toBe(false);
    });

    it('requires every primed ability to allow it, and answers false for none', () => {
      abilityContext.peek.mockReturnValue([
        ability([{ action: Action.create, subject: 'Invite' }]),
        boundToHousehold(),
      ]);

      expect(service.currentActorCan(Action.create, ResourceType.Invite, { householdId: 'hh-2' })).toBe(false);

      abilityContext.peek.mockReturnValue([]);

      expect(service.currentActorCan(Action.create, ResourceType.Invite, { householdId: 'hh-1' })).toBe(false);
    });

    // A `false` would send a caller on to its other permission, so a broken
    // condition would change what the request does instead of refusing it.
    it('refuses a condition the matcher cannot evaluate rather than answering false', () => {
      abilityContext.peek.mockReturnValue([
        ability([{ action: Action.create, subject: 'Invite', conditions: { household: { deletedAt: null } } }]),
      ]);

      expect(() =>
        service.currentActorCan(Action.create, ResourceType.Invite, { household: { deletedAt: null } }),
      ).toThrow(ForbiddenException);
    });
  });

  describe('userAbilityWithin', () => {
    const tx = {} as Prisma.TransactionClient;
    const graph = { id: 'user-sender' } as UserWithRoles;

    beforeEach(() => {
      permissionsService.loadUserRoleGraphWithin.mockResolvedValue(graph);
      abilityFactory.createForUser.mockReturnValue(
        ability([{ action: Action.create, subject: 'Invite', conditions: { householdId: 'hh-1' } }]),
      );
    });

    it("asks the named user's own ability, built once from the graph the transaction reads, not the actor's (#747)", async () => {
      const senderCan = await service.userAbilityWithin(tx, 'user-sender');

      expect(senderCan(Action.create, ResourceType.Invite, { householdId: 'hh-1' })).toBe(true);
      expect(senderCan(Action.create, ResourceType.Invite, { householdId: 'hh-2' })).toBe(false);

      expect(permissionsService.loadUserRoleGraphWithin).toHaveBeenCalledTimes(1);
      expect(permissionsService.loadUserRoleGraphWithin).toHaveBeenCalledWith(tx, 'user-sender');
      expect(permissionsService.getUserRoleGraph).not.toHaveBeenCalled();
      expect(abilityFactory.createForUser).toHaveBeenCalledTimes(1);
      expect(abilityFactory.createForUser).toHaveBeenCalledWith(graph);
      // The current actor's primed abilities play no part.
      expect(abilityContext.peek).not.toHaveBeenCalled();
    });

    it('answers a condition the matcher cannot evaluate with 500, not the 403 the acting user was never owed (#747)', async () => {
      abilityFactory.createForUser.mockReturnValue(
        ability([{ action: Action.create, subject: 'Invite', conditions: { household: { deletedAt: null } } }]),
      );
      const senderCan = await service.userAbilityWithin(tx, 'user-sender');

      const refusal = (() => {
        try {
          senderCan(Action.create, ResourceType.Invite, { household: { deletedAt: null } });
        } catch (error) {
          return error;
        }

        return undefined;
      })();

      expect(refusal).toBeInstanceOf(InternalServerErrorException);
      expect(refusal).toMatchObject({
        response: expect.objectContaining({ key: 'errors.permission.condition_unevaluable' }),
      });
    });
  });

  describe('loadFreshUserAbilities', () => {
    it("loads every user's graph in one committed read and never the cache (#1534)", async () => {
      const aliceGraph = { id: 'user-alice' } as UserWithRoles;
      const bobGraph = { id: 'user-bob' } as UserWithRoles;
      const aliceAbility = ability([{ action: Action.read, subject: 'Event' }]);
      const bobAbility = ability([{ action: Action.read, subject: 'Game' }]);
      permissionsService.loadUserRoleGraphs.mockResolvedValue(
        new Map([
          ['user-alice', aliceGraph],
          ['user-bob', bobGraph],
        ]),
      );
      abilityFactory.createForUser.mockImplementation((graph) => (graph === aliceGraph ? aliceAbility : bobAbility));

      const abilities = await service.loadFreshUserAbilities(['user-alice', 'user-bob']);

      expect(permissionsService.loadUserRoleGraphs).toHaveBeenCalledTimes(1);
      expect(permissionsService.loadUserRoleGraphs).toHaveBeenCalledWith(['user-alice', 'user-bob']);
      expect(permissionsService.getUserRoleGraph).not.toHaveBeenCalled();
      expect(abilities.get('user-alice')).toBe(aliceAbility);
      expect(abilities.get('user-bob')).toBe(bobAbility);
      // Nothing is primed: the abilities judge other users, not the actor.
      expect(abilityContext.prime).not.toHaveBeenCalled();
    });

    it('gives a user missing from the read an ability that allows nothing (#1534)', async () => {
      permissionsService.loadUserRoleGraphs.mockResolvedValue(new Map());
      abilityFactory.createForUser.mockImplementation((graph) => new AbilityFactory().createForUser(graph));

      const abilities = await service.loadFreshUserAbilities(['user-banned']);

      expect(abilityFactory.createForUser).toHaveBeenCalledWith(null);
      expect(abilities.get('user-banned')?.can(Action.read, 'Event')).toBe(false);
      expect(abilities.size).toBe(1);
    });
  });

  describe('primeCurrentUser', () => {
    const loadFor = async (userId: string): Promise<AppAbility> => {
      permissionsService.loadUserRoleGraphs.mockResolvedValue(new Map([[userId, { id: userId } as UserWithRoles]]));
      abilityFactory.createForUser.mockReturnValue(ability([{ action: Action.read, subject: 'Event' }]));

      const abilities = await service.loadFreshUserAbilities([userId]);

      return abilities.get(userId) as AppAbility;
    };

    let fresh: AppAbility;

    beforeEach(async () => {
      fresh = await loadFor('user-alice');
    });

    it("primes the current user actor's scope (#1534)", () => {
      auditContext.getActor.mockReturnValue({ kind: 'user', userId: 'user-alice' });

      service.primeCurrentUser('user-alice', fresh);

      expect(abilityContext.prime).toHaveBeenCalledTimes(1);
      expect(abilityContext.prime).toHaveBeenCalledWith([fresh]);
    });

    it('refuses to prime when the current actor is someone else (#1534)', () => {
      const others: (Actor | null)[] = [
        { kind: 'user', userId: 'user-bob' },
        { kind: 'anonymous', userId: 'user-alice' },
        { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-alice' },
        { kind: 'system', reason: 'test' },
        null,
      ];

      for (const actor of others) {
        auditContext.getActor.mockReturnValue(actor);

        expect(() => service.primeCurrentUser('user-alice', fresh)).toThrow(
          "Cannot prime user 'user-alice': the current actor is not that user",
        );
      }

      expect(abilityContext.prime).not.toHaveBeenCalled();
    });

    it('refuses to prime an ability loaded for someone else (#1534)', async () => {
      const bobs = await loadFor('user-bob');
      auditContext.getActor.mockReturnValue({ kind: 'user', userId: 'user-alice' });

      expect(() => service.primeCurrentUser('user-alice', bobs)).toThrow(
        "Cannot prime user 'user-alice': the ability was not loaded fresh for that user",
      );
      expect(abilityContext.prime).not.toHaveBeenCalled();
    });

    it('refuses to prime an ability not made by loadFreshUserAbilities (#1534)', () => {
      auditContext.getActor.mockReturnValue({ kind: 'user', userId: 'user-alice' });

      expect(() =>
        service.primeCurrentUser('user-alice', ability([{ action: Action.read, subject: 'Event' }])),
      ).toThrow("Cannot prime user 'user-alice': the ability was not loaded fresh for that user");
      expect(abilityContext.prime).not.toHaveBeenCalled();
    });
  });
});
