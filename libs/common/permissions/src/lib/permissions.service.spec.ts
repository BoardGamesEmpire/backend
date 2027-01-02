import type { PluginUnit } from '@bge/actor-context';
import type {
  PluginActiveManifestReading,
  PluginConfigVerdict,
  PluginHeldSettings,
  PluginRequestedPermission,
  PluginSettingsPart,
  User,
} from '@bge/database';
import {
  Action,
  CONSENT_UNIT_BINDING_REFUSAL,
  PERMISSION_CATALOG,
  PLUGIN_ACTIVE_MANIFEST_READER,
  PluginGrantScope,
  PluginGrantStatus,
  ResourceType,
  RiskLevel,
  SERVER_SCOPE_SENTINEL,
} from '@bge/database';
import type { FlushClient } from '@bge/redis';
import { CACHE_REDIS_CLIENT } from '@bge/redis';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb, makePermission, UNIT_BOUND_RULES, UNIT_ID_OFF_ID_COLUMN_RULES } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { createCache } from 'cache-manager';
import { Readable } from 'node:stream';
import { PluginAbilityRenderRejectionError } from './errors/plugin-ability-render-rejection.error';
import type { ApikeyWithScopes, UserPermissionWithPermission, UserWithRoles } from './interfaces';
import { PERMISSIONS_CACHE } from './permissions-cache';
import { PermissionsService } from './permissions.service';

/** A Redis client that records what the flush scans and unlinks, and whether anything closed it. */
function fakeFlushClient(keys: readonly string[] = []) {
  const scanned: string[] = [];
  const unlinked: string[] = [];
  const closed: string[] = [];
  const client = {
    scanned,
    unlinked,
    closed,
    scanStream(options: { match: string }): AsyncIterable<string[]> {
      scanned.push(options.match);
      return Readable.from([keys.slice()]);
    },
    async unlink(...removed: string[]): Promise<number> {
      unlinked.push(...removed);
      return removed.length;
    },
    disconnect(): void {
      closed.push('disconnect');
    },
    async quit(): Promise<void> {
      closed.push('quit');
    },
  } satisfies FlushClient & Record<string, unknown>;
  return client;
}

type FakeFlushClient = ReturnType<typeof fakeFlushClient>;

/** A manifest that declares every settings part (#581). */
const EVERY_PART = { household: true, server: true, user: true } as const;

/** A manifest none of whose parts requires a plugin secret, so no secret name is read (#581). */
const NO_REQUIRED_SECRETS = { household: false, server: false, user: false } as const;

/** A settings judge, as the active manifest gives one (#581). */
type SettingsJudge = jest.Mock<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>;

/**
 * A valid reading whose active manifest requests `requested`. The rest of the
 * manifest (#1151) is not what these cases exercise, so it reads as a
 * household-scope manifest every settings document conforms to.
 */
function activeManifestReading(requested: readonly PluginRequestedPermission[]): PluginActiveManifestReading {
  return {
    valid: true,
    manifest: {
      requested,
      householdSurface: true,
      judgeSettings: () => 'conforms',
      parts: EVERY_PART,
      requiresSecrets: NO_REQUIRED_SECRETS,
    },
  };
}

describe('PermissionsService', () => {
  let service: PermissionsService;
  let db: MockDatabaseService;
  let cache: Cache;
  let redis: FakeFlushClient;
  let reader: { read: jest.Mock<PluginActiveManifestReading, [unknown]> };

  beforeEach(async () => {
    // A real in-memory cache, not a stub: whether a cached graph still counts
    // as a hit depends on what an eviction wrote since it was cached.
    cache = createCache();
    redis = fakeFlushClient();
    reader = { read: jest.fn().mockReturnValue(activeManifestReading([])) };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        PermissionsService,
        { provide: PERMISSIONS_CACHE, useValue: cache },
        { provide: CACHE_REDIS_CLIENT, useValue: redis },
        { provide: PLUGIN_ACTIVE_MANIFEST_READER, useValue: reader },
      ],
    });

    service = module.get(PermissionsService);
    db = mockDb;
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('getApiKeyScopeGraph', () => {
    it('returns the cached graph without hitting the database on a cache hit', async () => {
      const apiKey = makeApiKeyGraph();
      db.apikey.findUnique.mockResolvedValue(apiKey);
      await service.getApiKeyScopeGraph('key-1');

      const result = await service.getApiKeyScopeGraph('key-1');

      expect(result).toBe(apiKey);
      expect(db.apikey.findUnique).toHaveBeenCalledTimes(1);
    });

    // The key's rules render its permissions' conditions against its owner's
    // graph, matched by permission id (#266).
    it('loads the key with scopes, each with its permission and conditions, and caches it on a miss (#266)', async () => {
      const set = jest.spyOn(cache, 'set');
      const apiKey = makeApiKeyGraph();
      db.apikey.findUnique.mockResolvedValue(apiKey);

      const result = await service.getApiKeyScopeGraph('key-1');

      expect(db.apikey.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'key-1' },
          include: expect.objectContaining({
            scopes: expect.objectContaining({
              // A scope over a retired catalog row confers nothing (#235).
              where: { permission: { retiredAt: null } },
              include: {
                permission: {
                  select: { id: true, action: true, subject: true, inverted: true, conditions: true, fields: true },
                },
              },
            }),
          }),
        }),
      );
      expect(set).toHaveBeenCalledWith('bge:apikey:scopes:key-1', expect.anything(), expect.any(Number));
      expect(result).toBe(apiKey);
    });

    it('returns null and does not cache when the key is missing (revoked)', async () => {
      db.apikey.findUnique.mockResolvedValue(null);

      const result = await service.getApiKeyScopeGraph('gone');

      expect(result).toBeNull();
      expect(await cache.get('bge:apikey:scopes:gone')).toBeUndefined();
    });
  });

  describe('loadUserRoleGraphWithin', () => {
    it("reads on the caller's transaction, past a cached graph, and caches nothing (#747)", async () => {
      // Both reads stamp their own expiry cutoff; a frozen clock keeps the two
      // queries comparable when they straddle a millisecond.
      jest.useFakeTimers({ now: new Date('2026-10-22T12:00:00Z') });

      try {
        const stale = makeUserGraph();
        db.user.findUnique.mockResolvedValue(stale as unknown as User);
        await service.getUserRoleGraph('user-1');
        const set = jest.spyOn(cache, 'set');

        const tx = { user: { findUnique: jest.fn().mockResolvedValue({ ...stale, roles: [] }) } };
        const result = await service.loadUserRoleGraphWithin(tx as never, 'user-1');

        expect(result).toEqual({ ...stale, roles: [] });
        // The same graph the cached read loads, asked of the transaction.
        const cachedRead = db.user.findUnique.mock.calls[0][0];
        expect(tx.user.findUnique).toHaveBeenCalledWith({
          ...cachedRead,
          where: { ...cachedRead.where, AND: { OR: expect.any(Array) } },
        });
        expect(db.user.findUnique).toHaveBeenCalledTimes(1);
        expect(set).not.toHaveBeenCalled();
        // The cached graph is left alone.
        await expect(service.getUserRoleGraph('user-1')).resolves.toBe(stale);
      } finally {
        jest.useRealTimers();
      }
    });

    it('reads a user under a ban in force as no graph, as better-auth refuses them a sign-in (#747)', async () => {
      const now = new Date('2026-10-22T12:00:00Z');
      jest.useFakeTimers({ now });

      try {
        const tx = { user: { findUnique: jest.fn().mockResolvedValue(null) } };
        await expect(service.loadUserRoleGraphWithin(tx as never, 'user-1')).resolves.toBeNull();

        // Not banned, or banned with an expiry already past. The flag is never
        // NULL (#893), so no arm reads it as a state of its own.
        expect(tx.user.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'user-1', AND: { OR: [{ banned: false }, { banExpires: { lte: now } }] } },
          }),
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('loadUserRoleGraphs', () => {
    it('reads every user in one read, with the graph and ban rule a single read uses, and caches nothing (#732)', async () => {
      const now = new Date('2026-10-22T12:00:00Z');
      jest.useFakeTimers({ now });

      try {
        const tx = { user: { findUnique: jest.fn().mockResolvedValue(null) } };
        await service.loadUserRoleGraphWithin(tx as never, 'user-1');
        const set = jest.spyOn(cache, 'set');
        const first = makeUserGraph({ id: 'user-1' });
        const second = makeUserGraph({ id: 'user-2' });
        db.user.findMany.mockResolvedValue([first, second] as unknown as User[]);

        const graphs = await service.loadUserRoleGraphs(['user-1', 'user-2']);

        expect(graphs).toEqual(
          new Map([
            ['user-1', first],
            ['user-2', second],
          ]),
        );
        const single = tx.user.findUnique.mock.calls[0][0];
        expect(db.user.findMany).toHaveBeenCalledWith({
          select: single.select,
          where: { id: { in: ['user-1', 'user-2'] }, AND: single.where.AND },
        });
        expect(set).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('leaves out a user the read does not return, as one banned or deleted (#906)', async () => {
      db.user.findMany.mockResolvedValue([makeUserGraph({ id: 'user-1' })] as unknown as User[]);

      const graphs = await service.loadUserRoleGraphs(['user-1', 'user-2']);

      expect(graphs.has('user-2')).toBe(false);
    });

    it('reads nothing for no users', async () => {
      await expect(service.loadUserRoleGraphs([])).resolves.toEqual(new Map());
      expect(db.user.findMany).not.toHaveBeenCalled();
    });
  });

  describe('loadApiKeyScopeGraphs (#723)', () => {
    it('reads every key in one read, with the scopes a single read uses, past the cache and caching nothing', async () => {
      const stale = makeApiKeyGraph();
      db.apikey.findUnique.mockResolvedValue(stale);
      await service.getApiKeyScopeGraph('key-1');
      const set = jest.spyOn(cache, 'set');
      const fresh = { ...makeApiKeyGraph(), name: 'Renamed since it was cached' };
      db.apikey.findMany.mockResolvedValue([fresh]);

      const graphs = await service.loadApiKeyScopeGraphs(['key-1']);

      expect(graphs).toEqual(new Map([['key-1', fresh]]));
      expect(db.apikey.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ include: db.apikey.findUnique.mock.calls[0][0].include }),
      );
      expect(set).not.toHaveBeenCalled();
      // The cached graph is left alone.
      await expect(service.getApiKeyScopeGraph('key-1')).resolves.toBe(stale);
    });

    it('reads only keys still usable: enabled or unset, and not past their expiry, as better-auth checks a key', async () => {
      const now = new Date('2026-10-26T12:00:00Z');
      jest.useFakeTimers({ now });

      try {
        db.apikey.findMany.mockResolvedValue([]);

        await service.loadApiKeyScopeGraphs(['key-1', 'key-2']);

        expect(db.apikey.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              id: { in: ['key-1', 'key-2'] },
              AND: [
                { OR: [{ enabled: null }, { enabled: true }] },
                { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
              ],
            },
          }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('leaves out a key the read does not return, as one deleted, disabled or expired', async () => {
      db.apikey.findMany.mockResolvedValue([makeApiKeyGraph()]);

      const graphs = await service.loadApiKeyScopeGraphs(['key-1', 'key-2']);

      expect(graphs.has('key-2')).toBe(false);
    });

    it('reads nothing for no keys', async () => {
      await expect(service.loadApiKeyScopeGraphs([])).resolves.toEqual(new Map());
      expect(db.apikey.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getUserRoleGraph', () => {
    it('returns the cached graph without hitting the database on a cache hit', async () => {
      const graph = makeUserGraph();
      db.user.findUnique.mockResolvedValue(graph as unknown as User);
      await service.getUserRoleGraph('user-1');

      const result = await service.getUserRoleGraph('user-1');

      expect(result).toBe(graph);
      expect(db.user.findUnique).toHaveBeenCalledTimes(1);
    });

    it('loads role, household, event, and direct-permission sources (expired excluded) and caches it', async () => {
      const set = jest.spyOn(cache, 'set');
      const graph = makeUserGraph();
      db.user.findUnique.mockResolvedValue(graph as unknown as User);

      const result = await service.getUserRoleGraph('user-1');

      expect(db.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          select: expect.objectContaining({
            // A retired catalog row (#235) must not reach the graph through a role.
            roles: {
              select: {
                role: {
                  select: {
                    name: true,
                    permissions: {
                      where: { revokedAt: null, permission: { retiredAt: null } },
                      select: { permission: true },
                    },
                  },
                },
              },
            },
            // Soft-deleted households must not contribute household-scoped grants.
            householdMember: expect.objectContaining({
              where: { household: { deletedAt: null } },
            }),
            permissions: expect.objectContaining({
              where: {
                OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
                permission: { retiredAt: null },
              },
              select: expect.objectContaining({
                inverted: true,
                resourceType: true,
                resourceId: true,
                expiresAt: true,
                permission: {
                  select: {
                    id: true,
                    action: true,
                    subject: true,
                    conditions: true,
                    fields: true,
                    inverted: true,
                    // What an API key's create screen lists for a direct permission (#1417).
                    slug: true,
                    riskLevel: true,
                    retiredAt: true,
                  },
                },
              }),
            }),
          }),
        }),
      );
      expect(set).toHaveBeenCalledWith('bge:user:permissions:user-1', expect.anything(), expect.any(Number));
      expect(result).toBe(graph);
    });

    it('userGraphSelect filters revoked grants on every role hop (#772)', async () => {
      db.user.findUnique.mockResolvedValue(makeUserGraph() as unknown as User);

      await service.getUserRoleGraph('user-1');

      const { select } = db.user.findUnique.mock.calls[0][0] as {
        select: {
          eventsAttended: { select: { role: { select: { role: { select: { permissions: { where: unknown } } } } } } };
          householdMember: { select: { role: { select: { role: { select: { permissions: { where: unknown } } } } } } };
          roles: { select: { role: { select: { permissions: { where: unknown } } } } };
        };
      };
      const hops = [
        select.roles.select.role.select.permissions.where,
        select.householdMember.select.role.select.role.select.permissions.where,
        select.eventsAttended.select.role.select.role.select.permissions.where,
      ];

      expect(hops).toHaveLength(3);
      for (const where of hops) {
        expect(where).toEqual({ revokedAt: null, permission: { retiredAt: null } });
      }
    });

    it('returns null and does not cache when the user is missing', async () => {
      db.user.findUnique.mockResolvedValue(null);

      const result = await service.getUserRoleGraph('gone');

      expect(result).toBeNull();
      expect(await cache.get('bge:user:permissions:gone')).toBeUndefined();
    });

    it('serves but does not cache a graph holding no global role', async () => {
      // Every provisioned user holds one, and provisioning writes them all in
      // one transaction, so a graph with none was read before that commit
      // (#490). Caching it would refuse the user for the whole TTL after their
      // roles exist. This request is still refused; the next one reloads.
      const graph = makeUserGraph({ roles: [] });
      db.user.findUnique.mockResolvedValue(graph as unknown as User);

      const result = await service.getUserRoleGraph('user-1');

      expect(result).toBe(graph);
      expect(await cache.get('bge:user:permissions:user-1')).toBeUndefined();
    });

    it('reads provisioning off the global roles alone, not off whatever else the graph grants', async () => {
      // A membership is not the mark provisioning leaves; a global role is. A
      // graph with one and not the other is not a provisioned user's graph.
      const graph = makeUserGraph({
        roles: [],
        householdMember: [{ householdId: 'hh-1', role: null }],
      });
      db.user.findUnique.mockResolvedValue(graph as unknown as User);

      await service.getUserRoleGraph('user-1');

      expect(await cache.get('bge:user:permissions:user-1')).toBeUndefined();
    });

    describe('cache TTL', () => {
      it('uses the default TTL when no permission expires within the window', async () => {
        const set = jest.spyOn(cache, 'set');
        db.user.findUnique.mockResolvedValue(makeUserGraph() as unknown as User);

        await service.getUserRoleGraph('user-1');

        expect(set).toHaveBeenCalledWith(
          'bge:user:permissions:user-1',
          expect.anything(),
          PermissionsService.CACHE_TTL_IN_MILLISECONDS,
        );
      });

      it('clamps the TTL to a soon-to-expire permission', async () => {
        const set = jest.spyOn(cache, 'set');
        const expiresInMs = 30_000;
        const graph = makeUserGraph({
          permissions: [makeGraphPermission(new Date(Date.now() + expiresInMs))],
        });
        db.user.findUnique.mockResolvedValue(graph as unknown as User);

        await service.getUserRoleGraph('user-1');

        const ttl = cachedTtl(set, 'bge:user:permissions:user-1');
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(expiresInMs);
      });

      it('floors the TTL when a permission expires sub-floor', async () => {
        const set = jest.spyOn(cache, 'set');
        const graph = makeUserGraph({
          permissions: [makeGraphPermission(new Date(Date.now() + 500))],
        });
        db.user.findUnique.mockResolvedValue(graph as unknown as User);

        await service.getUserRoleGraph('user-1');

        const ttl = cachedTtl(set, 'bge:user:permissions:user-1');
        expect(ttl).toBe(PermissionsService.MIN_CACHE_TTL_IN_MILLISECONDS);
      });

      it('ignores already-expired permissions when computing the TTL', async () => {
        const set = jest.spyOn(cache, 'set');
        const graph = makeUserGraph({
          permissions: [makeGraphPermission(new Date(Date.now() - 60_000))],
        });
        db.user.findUnique.mockResolvedValue(graph as unknown as User);

        await service.getUserRoleGraph('user-1');

        expect(set).toHaveBeenCalledWith(
          'bge:user:permissions:user-1',
          expect.anything(),
          PermissionsService.CACHE_TTL_IN_MILLISECONDS,
        );
      });

      /**
       * The TTL `cacheKey`'s entry was cached with. A load's first `set` can be
       * its key's version token, not the entry.
       */
      function cachedTtl(set: jest.SpiedFunction<Cache['set']>, cacheKey: string): number {
        return set.mock.calls.find(([key]) => key === cacheKey)?.[2] as number;
      }
    });
  });

  describe('cache invalidation', () => {
    it('apiKeyScopeCacheKey is the single source of truth for the API-key scope format', () => {
      expect(PermissionsService.apiKeyScopeCacheKey('key-1')).toBe('bge:apikey:scopes:key-1');
    });

    it('userGraphCacheKey is the single source of truth for the key format', () => {
      expect(PermissionsService.userGraphCacheKey('user-1')).toBe('bge:user:permissions:user-1');
    });

    it('cacheVersionKey is the single source of truth for the version-key format', () => {
      expect(PermissionsService.cacheVersionKey('bge:user:permissions:user-1')).toBe(
        'bge:cache-version:bge:user:permissions:user-1',
      );
    });

    it('invalidateUser deletes exactly that user graph key and writes it a version token', async () => {
      const del = jest.spyOn(cache, 'del');
      const set = jest.spyOn(cache, 'set');

      await service.invalidateUser('user-1');

      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith('bge:user:permissions:user-1');
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith(
        'bge:cache-version:bge:user:permissions:user-1',
        expect.any(String),
        PermissionsService.CACHE_VERSION_TTL_IN_MILLISECONDS,
      );
    });

    it('invalidateUser writes a different token each time', async () => {
      // A repeat would let a load tagged after one eviction count as a hit
      // after the next.
      const versionKey = PermissionsService.cacheVersionKey('bge:user:permissions:user-1');

      await service.invalidateUser('user-1');
      const first = await cache.get(versionKey);
      await service.invalidateUser('user-1');

      expect(await cache.get(versionKey)).not.toBe(first);
    });

    it('invalidateUsers de-dupes and deletes one key per distinct user', async () => {
      const del = jest.spyOn(cache, 'del');

      await service.invalidateUsers(['user-1', 'user-2', 'user-1']);

      expect(del).toHaveBeenCalledTimes(2);
      expect(del).toHaveBeenCalledWith('bge:user:permissions:user-1');
      expect(del).toHaveBeenCalledWith('bge:user:permissions:user-2');
    });

    it('invalidateUsers writes each distinct user a version token', async () => {
      const set = jest.spyOn(cache, 'set');

      await service.invalidateUsers(['user-1', 'user-2', 'user-1']);

      expect(set).toHaveBeenCalledTimes(2);
      for (const userId of ['user-1', 'user-2']) {
        expect(set).toHaveBeenCalledWith(
          PermissionsService.cacheVersionKey(PermissionsService.userGraphCacheKey(userId)),
          expect.any(String),
          PermissionsService.CACHE_VERSION_TTL_IN_MILLISECONDS,
        );
      }
    });

    it('invalidateUsers no-ops on an empty set', async () => {
      const del = jest.spyOn(cache, 'del');
      const set = jest.spyOn(cache, 'set');

      await service.invalidateUsers([]);

      expect(del).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it('invalidateUsers drops nullish ids before evicting', async () => {
      const del = jest.spyOn(cache, 'del');

      await service.invalidateUsers(['user-1', null, undefined, 'user-1']);

      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith('bge:user:permissions:user-1');
    });

    it('invalidateUser swallows a cache failure and logs its message and stack (#1426)', async () => {
      // Best-effort; the TTL is the backstop.
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const failure = new Error('redis unreachable');
      jest.spyOn(cache, 'del').mockRejectedValueOnce(failure);

      await expect(service.invalidateUser('user-1')).resolves.toBeUndefined();
      expect(logError.mock.calls).toEqual([
        ['Failed to delete the cached permission graph for user user-1: redis unreachable', failure.stack],
      ]);
    });

    it('invalidateUser swallows a failed token write, and logs it apart from a failed delete (#1426)', async () => {
      // The graph is gone, but a load the eviction overtook can still cache
      // what it read, so the log has to say which of the two failed.
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const failure = new Error('OOM command not allowed');
      jest.spyOn(cache, 'set').mockRejectedValueOnce(failure);

      await expect(service.invalidateUser('user-1')).resolves.toBeUndefined();
      expect(logError.mock.calls).toEqual([
        [
          'Failed to replace the version token of the permission graph for user user-1: a load that began before this change can still cache what it read: OOM command not allowed',
          failure.stack,
        ],
      ]);
    });

    it('invalidateUsers evicts the rest when one eviction fails', async () => {
      const del = jest.spyOn(cache, 'del').mockRejectedValueOnce(new Error('redis unreachable'));

      await expect(service.invalidateUsers(['user-1', 'user-2'])).resolves.toBeUndefined();
      expect(del).toHaveBeenCalledTimes(2);
    });

    it('invalidateUsers evicts every user across multiple bounded batches', async () => {
      const del = jest.spyOn(cache, 'del');
      const ids = Array.from({ length: PermissionsService.EVICTION_BATCH_SIZE + 5 }, (_, i) => `user-${i}`);

      await service.invalidateUsers(ids);

      expect(del).toHaveBeenCalledTimes(ids.length);
    });
  });

  describe('evicting an API key scope graph (#440)', () => {
    it('evicts the key scope graph and replaces its version token (#440)', async () => {
      const del = jest.spyOn(cache, 'del');
      const set = jest.spyOn(cache, 'set');

      await service.invalidateApiKey('key-1');

      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith('bge:apikey:scopes:key-1');
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith(
        'bge:cache-version:bge:apikey:scopes:key-1',
        expect.any(String),
        PermissionsService.CACHE_VERSION_TTL_IN_MILLISECONDS,
      );
    });

    it('does nothing for a nullish id (#440)', async () => {
      const del = jest.spyOn(cache, 'del');
      const set = jest.spyOn(cache, 'set');

      await service.invalidateApiKey(null);
      await service.invalidateApiKey(undefined);
      await service.invalidateApiKeys([null, undefined]);

      expect(del).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it('dedupes and batches a bulk eviction (#440)', async () => {
      const del = jest.spyOn(cache, 'del');
      const unique = PermissionsService.EVICTION_BATCH_SIZE * 2 + 1;
      const ids = Array.from({ length: unique }, (_, i) => `key-${i}`);

      await service.invalidateApiKeys([...ids, 'key-0', null]);

      expect(del).toHaveBeenCalledTimes(unique);
      expect(del).toHaveBeenCalledWith('bge:apikey:scopes:key-0');
      expect(del).toHaveBeenCalledWith(`bge:apikey:scopes:key-${unique - 1}`);
    });

    it('logs and swallows a failed eviction, keeping its message and stack (#440, #1426)', async () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const failure = new Error('redis unreachable');
      jest.spyOn(cache, 'del').mockRejectedValueOnce(failure);

      await expect(service.invalidateApiKey('key-1')).resolves.toBeUndefined();

      expect(logError.mock.calls).toEqual([
        ['Failed to delete the cached API key scope graph for key key-1: redis unreachable', failure.stack],
      ]);
    });

    it('a load that began before the eviction is not served afterwards (#440)', async () => {
      // The load reads the scopes, the key's scopes change and evict, and only
      // then does the load write what it read (#588's race, for a key).
      const stale = makeApiKeyGraph();
      const current = makeApiKeyGraph();
      let begin!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => (begin = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      db.apikey.findUnique.mockImplementationOnce((() => {
        begin();
        return released.then(() => stale);
      }) as never);
      db.apikey.findUnique.mockResolvedValueOnce(current);

      const inFlight = service.getApiKeyScopeGraph('key-1');
      await started;
      await service.invalidateApiKey('key-1');
      release();

      await expect(inFlight).resolves.toBe(stale);
      await expect(service.getApiKeyScopeGraph('key-1')).resolves.toBe(current);
    });
  });

  describe('an eviction and a load of the same graph', () => {
    it('reloads a graph evicted since it was cached', async () => {
      const before = makeUserGraph({ householdMember: [{ householdId: 'hh-1', role: null }] });
      const after = makeUserGraph();
      db.user.findUnique
        .mockResolvedValueOnce(before as unknown as User)
        .mockResolvedValueOnce(after as unknown as User);
      await service.getUserRoleGraph('user-1');

      await service.invalidateUser('user-1');

      await expect(service.getUserRoleGraph('user-1')).resolves.toBe(after);
    });

    it('reloads after an eviction that lands while the graph is loading (#588)', async () => {
      // The load reads a membership, the removal commits and evicts, and only
      // then does the load write what it read. Deleting the key alone left
      // that write served until the TTL.
      const stale = makeUserGraph({ householdMember: [{ householdId: 'hh-1', role: null }] });
      const current = makeUserGraph();
      const load = pauseNextUserLoad(stale);
      db.user.findUnique.mockResolvedValueOnce(current as unknown as User);

      const inFlight = service.getUserRoleGraph('user-1');
      await load.started;
      await service.invalidateUser('user-1');
      load.release();

      // The request that read before the eviction still gets what it read.
      await expect(inFlight).resolves.toBe(stale);
      await expect(service.getUserRoleGraph('user-1')).resolves.toBe(current);
    });

    it('reloads after a bulk eviction that lands while the graph is loading', async () => {
      // Ownership transfers and household deletes evict through invalidateUsers.
      const stale = makeUserGraph({ householdMember: [{ householdId: 'hh-1', role: null }] });
      const current = makeUserGraph();
      const load = pauseNextUserLoad(stale);
      db.user.findUnique.mockResolvedValueOnce(current as unknown as User);

      const inFlight = service.getUserRoleGraph('user-1');
      await load.started;
      await service.invalidateUsers(['user-1', 'user-2']);
      load.release();
      await inFlight;

      await expect(service.getUserRoleGraph('user-1')).resolves.toBe(current);
    });

    it('reloads when the token an eviction wrote is gone by the next read', async () => {
      // The cache can drop the token before the entry it guards: it expires,
      // or a store under memory pressure evicts it. The key then holds no
      // token, which a load the eviction overtook mustn't match.
      const stale = makeUserGraph({ householdMember: [{ householdId: 'hh-1', role: null }] });
      const current = makeUserGraph();
      const load = pauseNextUserLoad(stale);
      db.user.findUnique.mockResolvedValueOnce(current as unknown as User);

      const inFlight = service.getUserRoleGraph('user-1');
      await load.started;
      await service.invalidateUser('user-1');
      load.release();
      await inFlight;
      await cache.del(PermissionsService.cacheVersionKey('bge:user:permissions:user-1'));

      await expect(service.getUserRoleGraph('user-1')).resolves.toBe(current);
    });

    it('caches the graph loaded after an eviction', async () => {
      // The token rejects only what was read before it was written; it mustn't
      // turn every later read into a miss.
      db.user.findUnique.mockResolvedValue(makeUserGraph() as unknown as User);
      await service.invalidateUser('user-1');

      await service.getUserRoleGraph('user-1');
      await service.getUserRoleGraph('user-1');

      expect(db.user.findUnique).toHaveBeenCalledTimes(1);
    });

    /**
     * Makes the next user-graph load wait for the test before it returns
     * `read`. `started` settles once the load has begun, so the version token
     * it is tagged with has already been read or written.
     */
    function pauseNextUserLoad(read: UserWithRoles): { release: () => void; started: Promise<void> } {
      let begin!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => (begin = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));

      db.user.findUnique.mockImplementationOnce((() => {
        begin();
        return released.then(() => read);
      }) as never);

      return { started, release };
    }
  });

  describe('invalidateAllGraphs (#772)', () => {
    it('invalidateAllGraphs removes every user and API-key graph and their version tokens', async () => {
      redis = fakeFlushClient(['namespace:permissions:cache:bge:user:permissions:u1']);
      const { module } = await createTestingModuleWithDb({
        providers: [
          PermissionsService,
          { provide: PERMISSIONS_CACHE, useValue: cache },
          { provide: CACHE_REDIS_CLIENT, useValue: redis },
          { provide: PLUGIN_ACTIVE_MANIFEST_READER, useValue: reader },
        ],
      });

      const removed = await module.get(PermissionsService).invalidateAllGraphs();

      expect(redis.scanned).toEqual([
        'namespace:permissions:cache:bge:user:permissions:*',
        'namespace:permissions:cache:bge:cache-version:bge:user:permissions:*',
        'namespace:permissions:cache:bge:apikey:scopes:*',
        'namespace:permissions:cache:bge:cache-version:bge:apikey:scopes:*',
      ]);
      expect(removed).toBe(4);
    });

    it('leaves the shared client open, because every other reader of the cache uses it (#772)', async () => {
      await service.invalidateAllGraphs();

      expect(redis.closed).toEqual([]);
    });
  });

  describe('getPluginGrantSnapshot (#60)', () => {
    const HOUSEHOLD_UNIT: PluginUnit = { scopeType: 'Household', householdId: 'hh-1' };

    /**
     * The server's document (`Plugin.config`) every plugin row holds unless a
     * test says otherwise. The rule judges it for every unit (#697), so a
     * judge that answers by document tells it apart by identity.
     */
    const SERVER_DOCUMENT = { webhookUrl: 'https://server.test' };

    const pluginRow = (overrides: Partial<{ config: unknown; enabled: boolean; uninstalledAt: Date | null }> = {}) => ({
      id: 'plugin-1',
      slug: 'acme.demo-plugin',
      version: '1.0.0',
      manifestJson: {},
      enabled: true,
      uninstalledAt: null,
      config: SERVER_DOCUMENT,
      ...overrides,
    });

    const grantRow = (
      permissionSlug: string,
      decidedRiskLevel: RiskLevel = RiskLevel.Low,
      // Server is the honest default for these fixtures: condition-free
      // catalog rows (the makePermission default) confer via server consent
      // only, and the unit-scope cases below opt in explicitly.
      scopeType: PluginGrantScope = PluginGrantScope.Server,
    ) => ({
      permissionSlug,
      decidedRiskLevel,
      scopeType,
    });

    /**
     * Seeds the grant read, and has the active manifest request every row's
     * permission at the row's scope, so a case about another guard is not
     * also decided by the manifest bound (#577).
     */
    const grantRows = (rows: readonly ReturnType<typeof grantRow>[]) => {
      db.pluginGrant.findMany.mockResolvedValue(rows as never);
      reader.read.mockReturnValue(
        activeManifestReading(rows.map(({ permissionSlug, scopeType }) => ({ slug: permissionSlug, scopeType }))),
      );
    };

    const servedUnitRow = { enabled: true, config: {} };

    beforeEach(() => {
      db.plugin.findUnique.mockResolvedValue(pluginRow() as never);
      db.householdPlugin.findUnique.mockResolvedValue(servedUnitRow as never);
      db.userPlugin.findUnique.mockResolvedValue(servedUnitRow as never);
      grantRows([]);
      db.permission.findMany.mockResolvedValue([] as never);
      db.pluginPermission.findMany.mockResolvedValue([] as never);
    });

    it('returns null when no Plugin row exists (dangling actor)', async () => {
      db.plugin.findUnique.mockResolvedValue(null as never);

      await expect(service.getPluginGrantSnapshot('ghost', HOUSEHOLD_UNIT)).resolves.toBeNull();
    });

    describe('serving predicate', () => {
      it.each<[string, Partial<{ enabled: boolean; uninstalledAt: Date | null }>]>([
        ['the plugin is disabled', { enabled: false }],
        ['the plugin is tombstoned', { uninstalledAt: new Date('2026-08-01T00:00:00Z') }],
      ])('is not servable when %s — and grants are never read', async (_label, overrides) => {
        db.plugin.findUnique.mockResolvedValue(pluginRow(overrides) as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });

      it.each<[string, { config: unknown; enabled: boolean } | null, PluginActiveManifestReading]>([
        ['the household unit enablement is missing', null, activeManifestReading([])],
        ['the household unit is disabled', { enabled: false, config: {} }, activeManifestReading([])],
        // Dormancy is independent of the household's own `enabled` intent
        // (#369): the unit enablement is enabled, and abilities must still stop
        // resolving. It is worked out from the active manifest (#1151).
        [
          'the household unit is dormant for scope',
          { enabled: true, config: {} },
          {
            valid: true,
            manifest: {
              requested: [],
              householdSurface: false,
              judgeSettings: () => 'conforms',
              parts: EVERY_PART,
              requiresSecrets: NO_REQUIRED_SECRETS,
            },
          },
        ],
        [
          'the household unit is dormant for configuration',
          { enabled: true, config: { webhookUrl: 42 } },
          {
            valid: true,
            manifest: {
              requested: [],
              householdSurface: true,
              // The server's settings conform, so the household's own are what read dormant.
              judgeSettings: (part) => (part === 'server' ? 'conforms' : 'rejected'),
              parts: EVERY_PART,
              requiresSecrets: NO_REQUIRED_SECRETS,
            },
          },
        ],
      ])('is not servable when %s', async (_label, row, reading) => {
        db.householdPlugin.findUnique.mockResolvedValue(row as never);
        reader.read.mockReturnValue(reading);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false });
        expect(db.householdPlugin.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { householdId_pluginId: { householdId: 'hh-1', pluginId: 'plugin-1' } },
          }),
        );
      });

      it('is servable while a required permission is still pending, and confers only what was granted (#1149)', async () => {
        // The grant read selects Granted rows only, so the pending slug never
        // reaches the snapshot; the unit keeps serving on what it did grant
        // (#1061, #1063: consent no longer gates serving).
        grantRows([grantRow('read:game', RiskLevel.Medium)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game', riskLevel: RiskLevel.Medium }),
        ] as never);
        reader.read.mockReturnValue(
          activeManifestReading([
            { slug: 'read:game', scopeType: PluginGrantScope.Server },
            { slug: 'update:game', scopeType: PluginGrantScope.Server },
          ]),
        );

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true });
        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['read:game']);
        expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ status: PluginGrantStatus.Granted }) }),
        );
      });

      it('checks the UserPlugin row for user units (#225 parity)', async () => {
        db.userPlugin.findUnique.mockResolvedValue({ enabled: false } as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'User', userId: 'u-1' });

        expect(snapshot).toMatchObject({ servable: false });
        expect(db.userPlugin.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { userId_pluginId: { userId: 'u-1', pluginId: 'plugin-1' } } }),
        );
      });

      it('needs no enablement row for Server units — the plugin-level predicate is the whole answer', async () => {
        const snapshot = await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(snapshot).toMatchObject({ servable: true });
        expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
        expect(db.userPlugin.findUnique).not.toHaveBeenCalled();
      });
    });

    describe('grant scoping', () => {
      it('reads Granted rows for the Server sentinel plus the unit coordinates — never another unit', async () => {
        await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              pluginId: 'plugin-1',
              status: PluginGrantStatus.Granted,
              OR: [
                { scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL },
                { scopeType: PluginGrantScope.Household, scopeId: 'hh-1' },
              ],
            }),
          }),
        );
      });

      it('reads only Server rows for a Server unit', async () => {
        await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              OR: [{ scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL }],
            }),
          }),
        );
      });
    });

    describe('grant → snapshot split and guards', () => {
      it('splits surviving grants into core permissions and own-namespace slugs', async () => {
        grantRows([grantRow('read:game', RiskLevel.Medium), grantRow('plugin|acme.demo-plugin|manage:digest')]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game', riskLevel: RiskLevel.Medium }),
        ] as never);
        db.pluginPermission.findMany.mockResolvedValue([
          { slug: 'plugin|acme.demo-plugin|manage:digest', riskLevel: RiskLevel.Low },
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['read:game']);
        expect(snapshot?.ownGrantSlugs).toEqual(['plugin|acme.demo-plugin|manage:digest']);
        expect(db.pluginPermission.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ pluginId: 'plugin-1' }),
          }),
        );
      });

      it('excludes a grant whose decidedRiskLevel no longer covers the current risk', async () => {
        grantRows([grantRow('read:game', RiskLevel.Low)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game', riskLevel: RiskLevel.High }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions).toEqual([]);
      });

      it('keeps a grant decided at or above the current risk', async () => {
        grantRows([grantRow('read:game', RiskLevel.Critical)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game', riskLevel: RiskLevel.High }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['read:game']);
      });

      it('confers nothing for a grant whose catalog row is gone', async () => {
        grantRows([grantRow('read:vanished')]);
        db.permission.findMany.mockResolvedValue([] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true, corePermissions: [], ownGrantSlugs: [] });
      });

      it('throws the typed rejection for a grant row naming another plugin’s namespace — corruption, not drift', async () => {
        // Not through grantRows: no valid manifest can request another
        // plugin's namespace, so the corruption must be caught before the
        // manifest bound would quietly drop the row (#577).
        db.pluginGrant.findMany.mockResolvedValue([grantRow('plugin|acme.other-plugin|manage:digest')] as never);

        await expect(service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT)).rejects.toThrow(
          expect.objectContaining({
            reason: 'foreign-namespace-slug',
            permissionSlug: 'plugin|acme.other-plugin|manage:digest',
            pluginSlug: 'acme.demo-plugin',
          }),
        );
      });

      it('throws the typed rejection (not a raw RangeError) for an enveloped-but-unparseable grant slug', async () => {
        db.pluginGrant.findMany.mockResolvedValue([grantRow('plugin|acme.demo-plugin')] as never);

        await expect(service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT)).rejects.toThrow(
          expect.objectContaining({ reason: 'malformed-slug', permissionSlug: 'plugin|acme.demo-plugin' }),
        );
      });

      it("a household-scope grant confers a core permission when its row names the household's own id (#591)", async () => {
        grantRows([grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['update:calendar']);
      });

      it('excludes a unit-scope grant over a CONDITION-FREE core permission — nothing bounds it to the unit', async () => {
        // The sharp case: a condition-free High-risk seed consented at
        // household scope would otherwise become an unscoped type-level
        // rule — one unit's consent reading as server-wide authority.
        grantRows([grantRow('read:event', RiskLevel.High, PluginGrantScope.Household)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:event', riskLevel: RiskLevel.High, conditions: null }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions).toEqual([]);
      });

      describe('a unit-scope decision confers only a permission that binds the consenting unit (#591)', () => {
        const USER_UNIT: PluginUnit = { scopeType: 'User', userId: 'u-1' };

        /** One Granted decision at the unit's own scope over `slug`, carrying its real catalog conditions. */
        const conferredAt = async (
          slug: string,
          scopeType: typeof PluginGrantScope.Household | typeof PluginGrantScope.User,
        ) => {
          const entry = PERMISSION_CATALOG.find((permission) => permission.slug === slug);
          expect(entry).toBeDefined();
          grantRows([grantRow(slug, RiskLevel.Low, scopeType)]);
          db.permission.findMany.mockResolvedValue([
            makePermission({ slug, conditions: entry?.conditions as never }),
          ] as never);

          const snapshot = await service.getPluginGrantSnapshot(
            'plugin-1',
            scopeType === PluginGrantScope.Household ? HOUSEHOLD_UNIT : USER_UNIT,
          );

          return snapshot?.corePermissions.map((permission) => permission.slug);
        };

        // A fixed filter binds no unit: one household's consent to the
        // restore permissions would reach every deleted household.
        it.each([
          ['update:household:restore', PluginGrantScope.Household],
          ['update:household:restore', PluginGrantScope.User],
          ['update:household:restore:administer', PluginGrantScope.Household],
          ['update:household:restore:administer', PluginGrantScope.User],
          ['create:event', PluginGrantScope.Household],
          ['create:event', PluginGrantScope.User],
        ] as const)(
          'confers nothing for %s, whose fixed conditions bind no unit, at %s scope',
          async (slug, scopeType) => {
            await expect(conferredAt(slug, scopeType)).resolves.toEqual([]);
          },
        );

        it.each([PluginGrantScope.Household, PluginGrantScope.User] as const)(
          'confers an allowlisted public read at %s scope',
          async (scopeType) => {
            await expect(conferredAt('read:game:public', scopeType)).resolves.toEqual(['read:game:public']);
          },
        );

        // The unit's id on a field that holds no unit id binds nothing,
        // directly or through a relation filter: a row whose text is set to the
        // id would fall inside the unit's consent (#994).
        it.each(
          ([PluginGrantScope.Household, PluginGrantScope.User] as const).flatMap((consentScope) =>
            UNIT_ID_OFF_ID_COLUMN_RULES[consentScope].map((rule) => ({ consentScope, ...rule })),
          ),
        )(
          "refuses the consent unit's id on $label at $consentScope scope (#994)",
          async ({ consentScope, subject, conditions }) => {
            const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
            grantRows([grantRow('update:calendar', RiskLevel.Low, consentScope)]);
            db.permission.findMany.mockResolvedValue([
              makePermission({ slug: 'update:calendar', subject, conditions }),
            ] as never);

            const snapshot = await service.getPluginGrantSnapshot(
              'plugin-1',
              consentScope === PluginGrantScope.Household ? HOUSEHOLD_UNIT : USER_UNIT,
            );

            expect(snapshot?.corePermissions).toEqual([]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining(CONSENT_UNIT_BINDING_REFUSAL));
          },
        );
      });

      it('a consent decision stops conferring once its permission no longer binds the unit (#1150, #772)', async () => {
        // Both decisions are requested by the active manifest at household
        // scope. `create:event` carries the fixed conditions an Owner's edit can
        // leave behind, so it binds no unit; `update:calendar` still binds.
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const edited = PERMISSION_CATALOG.find((permission) => permission.slug === 'create:event');
        expect(edited).toBeDefined();
        grantRows([
          grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household),
          grantRow('create:event', RiskLevel.Low, PluginGrantScope.Household),
        ]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
          makePermission({ slug: 'create:event', conditions: edited?.conditions as never }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['update:calendar']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("'create:event'"));
      });

      it('excludes a granted core permission whose subject drifted to the all wildcard (the wildcard re-check)', async () => {
        grantRows([grantRow('read:everything', RiskLevel.Critical)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:everything', subject: 'all', riskLevel: RiskLevel.Low }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions).toEqual([]);
      });

      // Install refuses all three, and the ability denies the attendance-only
      // types and play notes after every allow, so a decision on one of them
      // changed after consent. The snapshot drops it rather than relying on
      // those other guards (#1206).
      it.each([
        ['an attendance-only type', 'read:event_chat_message', { subject: 'EventChatMessage' }],
        ['play notes', 'read:play_note:people', { subject: 'PlayNote' }],
        ['plugin administration', 'manage:plugin', { action: 'manage', subject: 'Plugin' }],
      ] as const)('confers nothing for a granted decision on %s, and warns (#1206)', async (_label, slug, rule) => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        grantRows([grantRow(slug, RiskLevel.Critical)]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug, riskLevel: RiskLevel.Medium, ...rule }),
        ] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`'${slug}'`));
      });

      it('skips the catalog reads entirely when nothing is granted', async () => {
        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true, corePermissions: [], ownGrantSlugs: [] });
        expect(db.permission.findMany).not.toHaveBeenCalled();
        expect(db.pluginPermission.findMany).not.toHaveBeenCalled();
      });
    });

    describe('bounded by the active manifest (#577)', () => {
      it('confers nothing for a granted decision on a permission the active manifest no longer requests', async () => {
        db.pluginGrant.findMany.mockResolvedValue([grantRow('read:game')] as never);
        db.permission.findMany.mockResolvedValue([makePermission({ slug: 'read:game' })] as never);
        reader.read.mockReturnValue(activeManifestReading([]));

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true, corePermissions: [], ownGrantSlugs: [] });
        expect(reader.read).toHaveBeenCalledWith({ slug: 'acme.demo-plugin', version: '1.0.0', manifestJson: {} });
      });

      it('confers nothing for a decision at a scope the manifest no longer requests the permission at', async () => {
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household),
        ] as never);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
        ] as never);
        reader.read.mockReturnValue(
          activeManifestReading([{ slug: 'update:calendar', scopeType: PluginGrantScope.Server }]),
        );

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true, corePermissions: [], ownGrantSlugs: [] });
      });

      it('a pre-consent on a permission only a staged manifest requests confers nothing (#1150)', async () => {
        // `update:game` is requested only by a staged update, so its decision is
        // a pre-consent. It sits beside a decision the active manifest does
        // request, which must keep conferring.
        grantRows([
          grantRow('read:game', RiskLevel.Low, PluginGrantScope.Household),
          grantRow('update:game', RiskLevel.Low, PluginGrantScope.Household),
        ]);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game', ...UNIT_BOUND_RULES.Household }),
          makePermission({ slug: 'update:game', ...UNIT_BOUND_RULES.Household }),
        ] as never);
        reader.read.mockReturnValue(
          activeManifestReading([{ slug: 'read:game', scopeType: PluginGrantScope.Household }]),
        );

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['read:game']);
      });

      it('confers a decision on a declared permission only while the active manifest requests it', async () => {
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('plugin|acme.demo-plugin|manage:digest'),
          grantRow('plugin|acme.demo-plugin|manage:archive'),
        ] as never);
        db.pluginPermission.findMany.mockResolvedValue([
          { slug: 'plugin|acme.demo-plugin|manage:digest', riskLevel: RiskLevel.Low },
          { slug: 'plugin|acme.demo-plugin|manage:archive', riskLevel: RiskLevel.Low },
        ] as never);
        reader.read.mockReturnValue(
          activeManifestReading([
            { slug: 'plugin|acme.demo-plugin|manage:digest', scopeType: PluginGrantScope.Server },
          ]),
        );

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot?.ownGrantSlugs).toEqual(['plugin|acme.demo-plugin|manage:digest']);
      });

      it('rejects when the stored manifest fails re-validation', async () => {
        db.pluginGrant.findMany.mockResolvedValue([grantRow('read:game')] as never);
        reader.read.mockReturnValue({ valid: false, detail: 'x' });

        const failure = await service
          .getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT)
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(PluginAbilityRenderRejectionError);
        expect(failure).toMatchObject({
          reason: 'invalid-stored-manifest',
          permissionSlug: null,
          pluginSlug: 'acme.demo-plugin',
          detail: 'x',
        });
      });

      it('confers nothing on a server unit that holds decisions when no reader is registered, and warns once', async () => {
        // With no reader the server's document cannot be judged either, so
        // the unit is not served at all (#697), and its decisions are never read.
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const withoutReader = new PermissionsService(db as never, cache, redis as never);
        db.pluginGrant.findMany.mockResolvedValue([grantRow('read:game')] as never);
        db.permission.findMany.mockResolvedValue([makePermission({ slug: 'read:game' })] as never);

        const snapshot = await withoutReader.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });
    });

    describe('getPluginGrantSnapshot: dormancy is worked out when read (#1151)', () => {
      const USER_UNIT: PluginUnit = { scopeType: 'User', userId: 'u-1' };

      /**
       * A valid reading of a manifest requesting `requested`, whose schema
       * answers `verdict` for every document but the server's, and
       * `serverVerdict` for that one. The server's document conforms unless a
       * test says otherwise, or the schema cannot be used, which says nothing
       * about any document (#697).
       */
      const manifestJudging = (
        verdict: PluginConfigVerdict,
        {
          householdSurface = true,
          requested = [] as readonly PluginRequestedPermission[],
          serverVerdict = verdict === 'schema-unusable' ? verdict : ('conforms' as PluginConfigVerdict),
        } = {},
      ) => {
        const judgeSettings: SettingsJudge = jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>(
          (part) => (part === 'server' ? serverVerdict : verdict),
        );
        reader.read.mockReturnValue({
          valid: true,
          manifest: {
            requested,
            householdSurface,
            judgeSettings,
            parts: EVERY_PART,
            requiresSecrets: NO_REQUIRED_SECRETS,
          },
        });

        return judgeSettings;
      };

      /** The settings parts the judge was asked about, each with the document it was given, in order. */
      const judged = (judgeSettings: SettingsJudge) =>
        judgeSettings.mock.calls.map(([part, held]) => [part, held.document]);

      /** A household-scope decision the active manifest requests, over a permission that binds the household. */
      const householdDecision = () => {
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household),
        ] as never);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
        ] as never);

        return [{ slug: 'update:calendar', scopeType: PluginGrantScope.Household }] as const;
      };

      it('confers nothing for a household whose retained settings the active schema rejects', async () => {
        db.householdPlugin.findUnique.mockResolvedValue({ enabled: true, config: { webhookUrl: 42 } } as never);
        const judgeSettings = manifestJudging('rejected', { requested: householdDecision() });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(judged(judgeSettings)).toContainEqual(['household', { webhookUrl: 42 }]);
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });

      it('confers nothing for a household under a manifest with no household surface', async () => {
        const judgeSettings = manifestJudging('conforms', { householdSurface: false, requested: householdDecision() });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        // Only the server's settings are judged: the household's never are (#697).
        expect(judged(judgeSettings)).toEqual([['server', SERVER_DOCUMENT]]);
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });

      it('confers nothing for a household under a config schema that cannot be used', async () => {
        manifestJudging('schema-unusable', { requested: householdDecision() });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });

      it('serves a household whose document conforms', async () => {
        db.householdPlugin.findUnique.mockResolvedValue({
          enabled: true,
          config: { webhookUrl: 'https://x.test' },
        } as never);
        const judgeSettings = manifestJudging('conforms', { requested: householdDecision() });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true });
        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['update:calendar']);
        // Each part judges its own document (#581).
        expect(judged(judgeSettings)).toEqual([
          ['server', SERVER_DOCUMENT],
          ['household', { webhookUrl: 'https://x.test' }],
        ]);
      });

      it('reads the stored manifest once per resolution', async () => {
        manifestJudging('conforms', { requested: householdDecision() });

        await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        // The dormancy rule and the manifest bound share one reading.
        expect(reader.read).toHaveBeenCalledTimes(1);

        await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        // Never cached across resolutions: a new manifest takes effect on the next one.
        expect(reader.read).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['while it holds decisions', true],
        ['while it holds none', false],
      ])(
        "refuses a switched-on household's ability when the stored manifest cannot be read, %s",
        async (_label, withDecisions) => {
          if (withDecisions) {
            householdDecision();
          }

          reader.read.mockReturnValue({ valid: false, detail: 'manifest.scope: invalid' });

          const failure = await service
            .getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT)
            .catch((error: unknown) => error);

          expect(failure).toBeInstanceOf(PluginAbilityRenderRejectionError);
          expect(failure).toMatchObject({ reason: 'invalid-stored-manifest', detail: 'manifest.scope: invalid' });
        },
      );

      it.each<[string, PluginUnit, RegExp]>([
        ['a household', HOUSEHOLD_UNIT, /household hh-1 can run the plugin; not serving it/],
        ['a user', USER_UNIT, /user u-1 can run the plugin; not serving it/],
        ['the Server unit', { scopeType: 'Server' }, /the Server unit can run the plugin; not serving it/],
      ])(
        'does not serve %s in a process with no manifest reader, and warns once (#1151, #697)',
        async (_label, unit, named) => {
          // With no reader the server's document cannot be judged, and the
          // rule judges it for every unit, so no unit is served, whether or
          // not it holds a decision to confer.
          const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
          const withoutReader = new PermissionsService(db as never, cache, redis as never);
          householdDecision();

          const snapshot = await withoutReader.getPluginGrantSnapshot('plugin-1', unit);

          expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
          expect(warn).toHaveBeenCalledTimes(1);
          // The warning names the unit it could not judge, not only the plugin.
          expect(warn).toHaveBeenCalledWith(expect.stringMatching(named));
          expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
        },
      );

      it.each<[string, () => void]>([
        [
          'an uninstalled plugin',
          () => db.plugin.findUnique.mockResolvedValue(pluginRow({ uninstalledAt: new Date('2026-11-01') }) as never),
        ],
        ['a switched-off plugin', () => db.plugin.findUnique.mockResolvedValue(pluginRow({ enabled: false }) as never)],
        ['a household with no unit enablement', () => db.householdPlugin.findUnique.mockResolvedValue(null as never)],
        [
          'a switched-off household unit',
          () => db.householdPlugin.findUnique.mockResolvedValue({ enabled: false, config: {} } as never),
        ],
      ])('refuses %s before reading its manifest', async (_label, arrange) => {
        arrange();
        householdDecision();
        reader.read.mockImplementation(() => {
          throw new Error('the manifest must not be read');
        });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(reader.read).not.toHaveBeenCalled();
      });

      it("judges the server's document and nothing else for the Server unit (#697)", async () => {
        grantRows([]);
        const judgeSettings = manifestJudging('conforms');

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(snapshot).toMatchObject({ servable: true });
        // Read even with no decision to bound: the rule needs the schema.
        expect(reader.read).toHaveBeenCalledTimes(1);
        expect(judged(judgeSettings)).toEqual([['server', SERVER_DOCUMENT]]);
      });

      // A user's own settings are judged by the user part, as a household's
      // are by the household part (#228).
      it("judges the server's document, then the user's own by the user part, for a user unit (#228)", async () => {
        db.userPlugin.findUnique.mockResolvedValue({ enabled: true, config: { digestDay: 'monday' } } as never);
        grantRows([]);
        const judgeSettings = manifestJudging('conforms');

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', USER_UNIT);

        expect(snapshot).toMatchObject({ servable: true });
        expect(judged(judgeSettings)).toEqual([
          ['server', SERVER_DOCUMENT],
          ['user', { digestDay: 'monday' }],
        ]);
      });

      it('confers nothing for a user whose own settings the user part rejects, whatever the household surface (#225, #228)', async () => {
        db.userPlugin.findUnique.mockResolvedValue({ enabled: true, config: { digestDay: 42 } } as never);
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('update:profile', RiskLevel.Low, PluginGrantScope.User),
        ] as never);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:profile', ...UNIT_BOUND_RULES.User }),
        ] as never);
        manifestJudging('rejected', {
          householdSurface: false,
          requested: [{ slug: 'update:profile', scopeType: PluginGrantScope.User }],
        });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', USER_UNIT);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      });
    });

    /**
     * The server's settings (`Plugin.config`) are judged for every unit, since
     * every unit runs on them (#697). While the active schema rejects them the
     * plugin runs for nobody: the Server unit reads needs_configuration, every
     * household and user unit reads unavailable, and none confers anything.
     */
    describe("getPluginGrantSnapshot: the server's settings (#697)", () => {
      const USER_UNIT: PluginUnit = { scopeType: 'User', userId: 'u-1' };
      const REJECTED_SERVER_DOCUMENT = { webhookUrl: 42 };

      /**
       * One decision at each scope, each over a permission that confers at its
       * own scope, all requested by a manifest whose server part rejects
       * exactly `REJECTED_SERVER_DOCUMENT` (#581).
       */
      const decisionAtEveryScope = () => {
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('read:game', RiskLevel.Low, PluginGrantScope.Server),
          grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household),
          grantRow('update:profile', RiskLevel.Low, PluginGrantScope.User),
        ] as never);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'read:game' }),
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
          makePermission({ slug: 'update:profile', ...UNIT_BOUND_RULES.User }),
        ] as never);
        const judgeSettings: SettingsJudge = jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>(
          (part, held) => (part === 'server' && held.document === REJECTED_SERVER_DOCUMENT ? 'rejected' : 'conforms'),
        );
        reader.read.mockReturnValue({
          valid: true,
          manifest: {
            requested: [
              { slug: 'read:game', scopeType: PluginGrantScope.Server },
              { slug: 'update:calendar', scopeType: PluginGrantScope.Household },
              { slug: 'update:profile', scopeType: PluginGrantScope.User },
            ],
            householdSurface: true,
            judgeSettings,
            parts: EVERY_PART,
            requiresSecrets: NO_REQUIRED_SECRETS,
          },
        });

        return judgeSettings;
      };

      it('confers nothing on any unit while the server document fails the active schema (#697)', async () => {
        db.plugin.findUnique.mockResolvedValue(pluginRow({ config: REJECTED_SERVER_DOCUMENT }) as never);
        const judgeSettings = decisionAtEveryScope();

        for (const unit of [{ scopeType: 'Server' } as const, HOUSEHOLD_UNIT, USER_UNIT]) {
          const snapshot = await service.getPluginGrantSnapshot('plugin-1', unit);

          expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        }

        // Refused before any decision is read, and the household's own
        // document is never judged: the server's outranks it.
        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
        expect(judgeSettings.mock.calls.map(([part, held]) => [part, held.document])).toEqual([
          ['server', REJECTED_SERVER_DOCUMENT],
          ['server', REJECTED_SERVER_DOCUMENT],
          ['server', REJECTED_SERVER_DOCUMENT],
        ]);
      });

      it('a Server unit missing a required secret needs configuration, and no unit is served (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(pluginRow({ config: {} }) as never);
        decisionAtEveryScope();
        // The server part requires the secret `token`, judged as the
        // runtime's `judgeSettings` judges it: present among the names held.
        const judgeSettings: SettingsJudge = jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>(
          (part, held) => (part === 'server' && !held.secrets.has('token') ? 'rejected' : 'conforms'),
        );
        reader.read.mockReturnValue({
          valid: true,
          manifest: {
            requested: [{ slug: 'read:game', scopeType: PluginGrantScope.Server }],
            householdSurface: true,
            judgeSettings,
            parts: EVERY_PART,
            requiresSecrets: { household: false, server: true, user: false },
          },
        });
        db.pluginSecret.findMany.mockResolvedValue([] as never);

        for (const unit of [{ scopeType: 'Server' } as const, HOUSEHOLD_UNIT, USER_UNIT]) {
          const snapshot = await service.getPluginGrantSnapshot('plugin-1', unit);

          expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
        }

        expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
        // One read of the set names per resolution, selecting no ciphertext.
        expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(3);
        expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ select: { pluginId: true, scopeType: true, scopeId: true, name: true } }),
        );

        // Setting the secret is the whole cure.
        db.pluginSecret.findMany.mockResolvedValue([
          { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL, name: 'token' },
        ] as never);
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('read:game', RiskLevel.Low, PluginGrantScope.Server),
        ] as never);
        db.permission.findMany.mockResolvedValue([makePermission({ slug: 'read:game' })] as never);

        await expect(service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' })).resolves.toMatchObject({
          servable: true,
        });
      });

      it("a household unit is served only while the household's own secrets hold the required one (#581)", async () => {
        db.plugin.findUnique.mockResolvedValue(pluginRow({ config: {} }) as never);
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('update:calendar', RiskLevel.Low, PluginGrantScope.Household),
        ] as never);
        db.permission.findMany.mockResolvedValue([
          makePermission({ slug: 'update:calendar', ...UNIT_BOUND_RULES.Household }),
        ] as never);
        // The household part requires the secret `apiKey`; the server part
        // requires none.
        const judgeSettings: SettingsJudge = jest.fn<PluginConfigVerdict, [PluginSettingsPart, PluginHeldSettings]>(
          (part, held) => (part === 'household' && !held.secrets.has('apiKey') ? 'rejected' : 'conforms'),
        );
        reader.read.mockReturnValue({
          valid: true,
          manifest: {
            requested: [{ slug: 'update:calendar', scopeType: PluginGrantScope.Household }],
            householdSurface: true,
            judgeSettings,
            parts: EVERY_PART,
            requiresSecrets: { household: true, server: false, user: false },
          },
        });
        const serverApiKey = {
          pluginId: 'plugin-1',
          scopeType: PluginGrantScope.Server,
          scopeId: SERVER_SCOPE_SENTINEL,
          name: 'apiKey',
        };
        const householdApiKey = { ...serverApiKey, scopeType: PluginGrantScope.Household, scopeId: 'hh-1' };

        // The server holds a secret of the same name, which must not stand in
        // for the household's: the household's set lacks it.
        db.pluginSecret.findMany.mockResolvedValue([serverApiKey] as never);

        await expect(service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT)).resolves.toMatchObject({
          servable: false,
          corePermissions: [],
        });
        expect(judgeSettings).toHaveBeenCalledWith('household', expect.objectContaining({ secrets: new Set() }));

        // Setting the secret on the household is the whole cure.
        db.pluginSecret.findMany.mockResolvedValue([serverApiKey, householdApiKey] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', HOUSEHOLD_UNIT);

        expect(snapshot).toMatchObject({ servable: true });
        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['update:calendar']);
        expect(judgeSettings).toHaveBeenLastCalledWith(
          'household',
          expect.objectContaining({ secrets: new Set(['apiKey']) }),
        );
      });

      it('reads no secret names for a plugin whose active manifest requires none (#581)', async () => {
        decisionAtEveryScope();

        for (const unit of [{ scopeType: 'Server' } as const, HOUSEHOLD_UNIT, USER_UNIT]) {
          await service.getPluginGrantSnapshot('plugin-1', unit);
        }

        expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
      });

      it('a Server unit is served again once its document conforms (#697)', async () => {
        db.plugin.findUnique.mockResolvedValue(pluginRow({ config: REJECTED_SERVER_DOCUMENT }) as never);
        decisionAtEveryScope();

        await expect(service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' })).resolves.toMatchObject({
          servable: false,
          corePermissions: [],
        });

        // A conforming settings write is the whole cure: nothing else changed.
        // The Server unit's coordinates read its own decision only.
        db.plugin.findUnique.mockResolvedValue(pluginRow({ config: { webhookUrl: 'https://fixed.test' } }) as never);
        db.pluginGrant.findMany.mockResolvedValue([
          grantRow('read:game', RiskLevel.Low, PluginGrantScope.Server),
        ] as never);
        db.permission.findMany.mockResolvedValue([makePermission({ slug: 'read:game' })] as never);

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(snapshot).toMatchObject({ servable: true });
        expect(snapshot?.corePermissions.map((permission) => permission.slug)).toEqual(['read:game']);
      });

      it.each<[string, PluginUnit]>([
        ['the Server unit', { scopeType: 'Server' }],
        ['a household', HOUSEHOLD_UNIT],
        ['a user', USER_UNIT],
      ])('confers nothing on %s under a config schema that cannot be used (#697)', async (_label, unit) => {
        decisionAtEveryScope();
        reader.read.mockReturnValue({
          valid: true,
          manifest: {
            requested: [],
            householdSurface: true,
            judgeSettings: () => 'schema-unusable',
            parts: EVERY_PART,
            requiresSecrets: NO_REQUIRED_SECRETS,
          },
        });

        const snapshot = await service.getPluginGrantSnapshot('plugin-1', unit);

        expect(snapshot).toMatchObject({ servable: false, corePermissions: [], ownGrantSlugs: [] });
      });

      it('rejects the ability of a Server unit with no decisions when the stored manifest cannot be read (#697)', async () => {
        // The rule needs the manifest for every unit now, so an unreadable one
        // is refused loudly whatever the unit holds, as a household's is.
        grantRows([]);
        reader.read.mockReturnValue({ valid: false, detail: 'manifest.scope: invalid' });

        const failure = await service
          .getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(PluginAbilityRenderRejectionError);
        expect(failure).toMatchObject({ reason: 'invalid-stored-manifest' });
      });

      it("selects the server's document with the plugin row (#697)", async () => {
        await service.getPluginGrantSnapshot('plugin-1', { scopeType: 'Server' });

        expect(db.plugin.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ select: expect.objectContaining({ config: true }) }),
        );
      });
    });
  });
});

function makeApiKeyGraph(scopes: ApikeyWithScopes['scopes'] = []): ApikeyWithScopes {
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
    rateLimitTimeWindow: 86_400_000,
    rateLimitMax: 10,
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    scopes: scopes.length
      ? scopes
      : [
          {
            id: 'scope-1',
            apiKeyId: 'key-1',
            permissionId: 'perm-1',
            resourceType: 'Household' as ApikeyWithScopes['scopes'][number]['resourceType'],
            resourceId: null,
            createdAt: new Date(),
            permission: {
              id: 'perm-1',
              action: Action.read,
              subject: 'Household',
              inverted: false,
              conditions: null,
              fields: [],
            },
          },
        ],
  };
}

/** A provisioned user's graph: every one holds a global role, `User` at the least. */
function makeUserGraph(overrides: Partial<UserWithRoles> = {}): UserWithRoles {
  return {
    id: 'user-1',
    roles: [{ role: { name: 'User', permissions: [] } }],
    householdMember: [],
    eventsAttended: [],
    permissions: [],
    ...overrides,
  };
}

function makeGraphPermission(expiresAt: Date | null): UserPermissionWithPermission {
  return {
    inverted: false,
    resourceType: ResourceType.Game,
    resourceId: null,
    expiresAt,
    permission: {
      id: 'perm-1',
      action: Action.read,
      subject: 'Game',
      conditions: {},
      fields: [],
      inverted: false,
      slug: 'read:game',
      riskLevel: RiskLevel.Low,
      retiredAt: null,
    },
  };
}
