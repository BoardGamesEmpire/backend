import type { PluginGrantAuthorityService } from '@bge/plugin';
import { PluginInstallAuthorityError } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { RegistryEntry, RegistryIndex } from '@boardgamesempire/plugin-manifest';
import { PluginRegistryCatalog } from './plugin-registry.catalog';
import type { PluginRegistryClient } from './plugin-registry.client';
import {
  PluginRegistryEntryNotFoundError,
  PluginRegistryReleaseNotOfferedError,
  PluginRegistrySourceNotFoundError,
} from './registry.errors';

const ADMIN = 'admin-1';
const SHA = 'a'.repeat(64);

const release = (version: string, name = 'digest') => ({
  version,
  tarballUrl: `https://registry.example.test/${name}-${version}.tgz`,
  sha256: SHA,
});

const entry = (slug: string, overrides: Partial<RegistryEntry> = {}): RegistryEntry => ({
  slug,
  displayName: { en: slug },
  description: { en: `${slug} description` },
  author: { name: 'Someone' },
  category: 'notification-channel',
  official: true,
  deprecated: false,
  releases: { stable: release('1.2.0', slug), beta: release('1.3.0-beta.2', slug) },
  ...overrides,
});

const indexOf = (entries: RegistryEntry[]): RegistryIndex => ({
  registrySchemaVersion: 1,
  slug: 'bge-official',
  name: 'Official',
  entries,
});

const sourceRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'src-1',
  slug: 'bge-official',
  name: 'Board Games Empire official registry',
  indexUrl: 'https://registry.example.test/index.json',
  official: true,
  registrySchemaVersion: null,
  lastFetchedAt: null,
  lastFetchError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

describe('PluginRegistryCatalog (#1097)', () => {
  let db: MockDatabaseService;
  let client: { fetchIndex: jest.Mock };
  let authority: { isServerAdmin: jest.Mock };
  let catalog: PluginRegistryCatalog;

  const enable = (...channels: string[]) =>
    db.systemSetting.findUniqueOrThrow.mockResolvedValue({
      pluginReleaseChannels: channels.map((channel) => channel[0].toUpperCase() + channel.slice(1)),
    } as never);

  // The client hands back the source row it recorded the outcome on; echoing the
  // one it was given is the case where the write changed nothing visible.
  const serve = (...entries: RegistryEntry[]) =>
    client.fetchIndex.mockImplementation(async (source: unknown) => ({
      index: indexOf(entries),
      skipped: [],
      source,
    }));

  beforeEach(() => {
    db = createMockDatabaseService();
    client = { fetchIndex: jest.fn() };
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    catalog = new PluginRegistryCatalog(
      client as unknown as PluginRegistryClient,
      db as never,
      authority as unknown as PluginGrantAuthorityService,
    );
    db.pluginRegistrySource.findUnique.mockResolvedValue(sourceRow() as never);
    enable('stable');
  });

  describe('browse', () => {
    it('offers only releases on enabled channels; switching beta on offers the beta (#1097)', async () => {
      serve(entry('digest'));

      const stable = await catalog.browse('bge-official', ADMIN);
      expect(stable.enabledChannels).toEqual(['stable']);
      expect(stable.entries[0].offered).toEqual({ channel: 'stable', release: release('1.2.0', 'digest') });

      enable('stable', 'beta');

      const both = await catalog.browse('bge-official', ADMIN);
      expect(both.enabledChannels).toEqual(['stable', 'beta']);
      expect(both.entries[0].offered).toEqual({ channel: 'beta', release: release('1.3.0-beta.2', 'digest') });
    });

    it('reads the enabled channels fresh on every call, never from a stored copy (#1097)', async () => {
      serve(entry('digest'));

      await catalog.browse('bge-official', ADMIN);
      await catalog.browse('bge-official', ADMIN);

      expect(db.systemSetting.findUniqueOrThrow).toHaveBeenCalledTimes(2);
      expect(db.systemSetting.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { singleton: true },
        select: { pluginReleaseChannels: true },
      });
    });

    it('lists an entry with nothing on an enabled channel, with its channels (#1097)', async () => {
      serve(entry('digest', { releases: { beta: release('1.3.0-beta.2', 'digest') } }));

      const { entries } = await catalog.browse('bge-official', ADMIN);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ offered: null, channels: ['beta'] });
    });

    it('lists a deprecated entry, flagged, so it can still be installed (#1097)', async () => {
      serve(entry('digest', { deprecated: true }));

      const { entries } = await catalog.browse('bge-official', ADMIN);

      expect(entries[0].entry.deprecated).toBe(true);
      expect(entries[0].offered).not.toBeNull();
    });

    it('the badge needs an official source (#1097)', async () => {
      serve(entry('digest', { official: true }), entry('plain', { official: false }));

      const official = await catalog.browse('bge-official', ADMIN);
      expect(official.entries.map((e) => e.badge)).toEqual([true, false]);

      db.pluginRegistrySource.findUnique.mockResolvedValue(sourceRow({ official: false }) as never);

      const thirdParty = await catalog.browse('bge-official', ADMIN);
      expect(thirdParty.entries.map((e) => e.badge)).toEqual([false, false]);
    });

    it('returns the source row as the fetch left it, not as it was before (#1097)', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(
        sourceRow({ lastFetchError: 'PLUGIN_REGISTRY_INDEX_MALFORMED' }) as never,
      );
      client.fetchIndex.mockResolvedValue({
        index: indexOf([entry('digest')]),
        skipped: [],
        source: sourceRow({ lastFetchError: null, lastFetchedAt: new Date(1) }),
      });

      const { source } = await catalog.browse('bge-official', ADMIN);

      expect(source).toMatchObject({ lastFetchError: null, lastFetchedAt: new Date(1) });
      expect(db.pluginRegistrySource.findUnique).toHaveBeenCalledTimes(1);
    });

    it('browse of an index with no plugins is an empty list', async () => {
      serve();

      await expect(catalog.browse('bge-official', ADMIN)).resolves.toMatchObject({ entries: [] });
    });

    it('returns the source row and fetches the index of that source', async () => {
      serve();

      const browse = await catalog.browse('bge-official', ADMIN);

      expect(browse.source.slug).toBe('bge-official');
      expect(client.fetchIndex).toHaveBeenCalledWith(expect.objectContaining({ slug: 'bge-official' }));
    });

    it('refuses a caller who is not a server admin before fetching', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(catalog.browse('bge-official', 'user-1')).rejects.toBeInstanceOf(PluginInstallAuthorityError);

      expect(client.fetchIndex).not.toHaveBeenCalled();
      expect(db.pluginRegistrySource.findUnique).not.toHaveBeenCalled();
    });

    it('an unknown registry slug is not found, and nothing is fetched', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(null);

      await expect(catalog.browse('nope', ADMIN)).rejects.toEqual(new PluginRegistrySourceNotFoundError('nope'));
      expect(client.fetchIndex).not.toHaveBeenCalled();
    });
  });

  describe('listSources', () => {
    it('lists the registry sources for a server admin, the official one first', async () => {
      db.pluginRegistrySource.findMany.mockResolvedValue([sourceRow()] as never);

      await expect(catalog.listSources(ADMIN)).resolves.toEqual([sourceRow()]);
      expect(db.pluginRegistrySource.findMany).toHaveBeenCalledWith({
        orderBy: [{ official: 'desc' }, { name: 'asc' }],
      });
    });

    it('refuses a caller who is not a server admin', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(catalog.listSources('user-1')).rejects.toBeInstanceOf(PluginInstallAuthorityError);
      expect(db.pluginRegistrySource.findMany).not.toHaveBeenCalled();
    });
  });

  describe('resolveRelease', () => {
    it('resolves the version the registry offers on an enabled channel', async () => {
      serve(entry('digest'));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).resolves.toEqual({
        registrySlug: 'bge-official',
        slug: 'digest',
        channel: 'stable',
        release: release('1.2.0', 'digest'),
      });
    });

    it('takes an older version, not only the newest, when its channel is enabled', async () => {
      enable('stable', 'beta');
      serve(entry('digest'));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).resolves.toMatchObject({
        channel: 'stable',
      });
    });

    it('prefers stable when two enabled channels carry the version', async () => {
      enable('stable', 'beta');
      serve(entry('digest', { releases: { stable: release('1.2.0'), beta: release('1.2.0') } }));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).resolves.toMatchObject({
        channel: 'stable',
      });
    });

    it('refuses a version not on an enabled channel, naming the offered one', async () => {
      serve(entry('digest'));

      const err = await catalog.resolveRelease('bge-official', 'digest', '1.3.0-beta.2').catch((e: unknown) => e);

      expect(err).toBeInstanceOf(PluginRegistryReleaseNotOfferedError);
      expect(err).toMatchObject({
        registrySlug: 'bge-official',
        slug: 'digest',
        version: '1.3.0-beta.2',
        offeredVersion: '1.2.0',
      });
    });

    it('names no offered version when nothing is on an enabled channel', async () => {
      serve(entry('digest', { releases: { beta: release('1.3.0-beta.2') } }));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.3.0-beta.2')).rejects.toMatchObject({
        offeredVersion: null,
      });
    });

    it('refuses a version the entry never listed', async () => {
      serve(entry('digest'));

      await expect(catalog.resolveRelease('bge-official', 'digest', '9.9.9')).rejects.toBeInstanceOf(
        PluginRegistryReleaseNotOfferedError,
      );
    });

    it('refuses an entry the index no longer lists', async () => {
      serve(entry('other'));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).rejects.toEqual(
        new PluginRegistryEntryNotFoundError('bge-official', 'digest'),
      );
    });

    it('an unknown registry slug is not found', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(null);

      await expect(catalog.resolveRelease('nope', 'digest', '1.2.0')).rejects.toBeInstanceOf(
        PluginRegistrySourceNotFoundError,
      );
    });

    it('leaves the authority check to its caller, the receiver (#1097)', async () => {
      serve(entry('digest'));

      await catalog.resolveRelease('bge-official', 'digest', '1.2.0');

      expect(authority.isServerAdmin).not.toHaveBeenCalled();
    });
  });
});
