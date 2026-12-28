import type { PluginGrantAuthorityService } from '@bge/plugin';
import { PluginInstallAuthorityError } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { RegistryEntry, RegistryIndex } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginRegistryCatalog } from './plugin-registry.catalog';
import type { PluginRegistryClient } from './plugin-registry.client';
import type { PluginRegistryReadError } from './registry.errors';
import {
  PluginRegistryEntryNotFoundError,
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistryReleaseNotOfferedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistrySourceDisabledError,
  PluginRegistrySourceNotFoundError,
  PluginRegistryUnreachableError,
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
  enabled: true,
  releaseChannels: [],
  addedById: null,
  registrySchemaVersion: null,
  lastFetchedAt: null,
  lastFetchError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

describe('PluginRegistryCatalog (#1097)', () => {
  let db: MockDatabaseService;
  let client: { fetchIndex: jest.Mock; readSource: jest.Mock };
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
    client = { fetchIndex: jest.fn(), readSource: jest.fn() };
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    catalog = new PluginRegistryCatalog(
      client as unknown as PluginRegistryClient,
      db as never,
      authority as unknown as PluginGrantAuthorityService,
    );
    db.pluginRegistrySource.findUnique.mockResolvedValue(sourceRow() as never);
    db.plugin.findMany.mockResolvedValue([]);
    db.plugin.findUnique.mockResolvedValue(null);
    enable('stable');
  });

  describe('browse', () => {
    it('offers only releases on enabled channels; switching beta on offers the beta (#1097)', async () => {
      serve(entry('digest'));

      const stable = await catalog.browse('bge-official', ADMIN);
      expect(stable.enabledChannels).toEqual(['stable']);
      expect(stable.entries[0].newest).toBe('stable');

      enable('stable', 'beta');

      const both = await catalog.browse('bge-official', ADMIN);
      expect(both.enabledChannels).toEqual(['stable', 'beta']);
      expect(both.entries[0].newest).toBe('beta');
    });

    // An admin sees what a channel holds before switching it on (#1101).
    it('shows every release, each marked enabled or not (#1101)', async () => {
      serve(entry('digest'));

      const { entries } = await catalog.browse('bge-official', ADMIN);

      expect(entries[0].releases).toEqual([
        { channel: 'stable', enabled: true, release: release('1.2.0', 'digest') },
        { channel: 'beta', enabled: false, release: release('1.3.0-beta.2', 'digest') },
      ]);
    });

    it('marks the newest among the enabled channels only, stable when two carry one version (#1101)', async () => {
      serve(entry('digest'));
      enable('stable');
      expect((await catalog.browse('bge-official', ADMIN)).entries[0].newest).toBe('stable');

      enable('stable', 'beta');
      expect((await catalog.browse('bge-official', ADMIN)).entries[0].newest).toBe('beta');

      enable('dev');
      expect((await catalog.browse('bge-official', ADMIN)).entries[0].newest).toBeNull();

      enable('stable', 'beta');
      serve(entry('digest', { releases: { stable: release('1.2.0'), beta: release('1.2.0') } }));
      expect((await catalog.browse('bge-official', ADMIN)).entries[0].newest).toBe('stable');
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

    it('lists an entry with nothing on an enabled channel (#1101)', async () => {
      serve(entry('digest', { releases: { beta: release('1.3.0-beta.2', 'digest') } }));

      const { entries } = await catalog.browse('bge-official', ADMIN);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ newest: null, releases: [{ channel: 'beta', enabled: false }] });
    });

    it('lists a deprecated entry, flagged, so it can still be installed (#1097)', async () => {
      serve(entry('digest', { deprecated: true }));

      const { entries } = await catalog.browse('bge-official', ADMIN);

      expect(entries[0].entry.deprecated).toBe(true);
      expect(entries[0].newest).not.toBeNull();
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

    it('answers the channels of the row the fetch returned, so one answer agrees with itself (#1101)', async () => {
      const onBoth = entry('digest', { releases: { stable: release('1.0.0'), beta: release('1.1.0') } });
      client.fetchIndex.mockResolvedValue({
        index: indexOf([onBoth]),
        skipped: [],
        source: sourceRow({ releaseChannels: ['Beta'] }),
      });

      const browse = await catalog.browse('bge-official', ADMIN);

      expect(browse.enabledChannels).toEqual(['beta']);
      expect(browse.entries[0].releases.map(({ channel, enabled }) => [channel, enabled])).toEqual([
        ['stable', false],
        ['beta', true],
      ]);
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

  // The source's own set of release channels replaces the server's for that
  // source; unset (stored as an empty list) follows the server's (#1101).
  describe("a source's own release channels (#1101)", () => {
    const ownSet = (releaseChannels: string[]) =>
      db.pluginRegistrySource.findUnique.mockResolvedValue(sourceRow({ releaseChannels }) as never);

    it("replaces the server's set, both ways", async () => {
      ownSet(['Beta']);
      enable('stable');
      serve(entry('digest'));

      const { enabledChannels, entries } = await catalog.browse('bge-official', ADMIN);

      expect(enabledChannels).toEqual(['beta']);
      expect(entries[0].releases.map((listed) => listed.enabled)).toEqual([false, true]);
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.3.0-beta.2')).resolves.toMatchObject({
        channel: 'beta',
      });
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).rejects.toBeInstanceOf(
        PluginRegistryReleaseNotOfferedError,
      );
    });

    it("follows the server's set when it has none", async () => {
      ownSet([]);
      enable('stable');
      serve(entry('digest'));

      const { enabledChannels } = await catalog.browse('bge-official', ADMIN);

      expect(enabledChannels).toEqual(['stable']);
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).resolves.toMatchObject({
        channel: 'stable',
      });
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.3.0-beta.2')).rejects.toBeInstanceOf(
        PluginRegistryReleaseNotOfferedError,
      );
    });

    it('answers its channels stable first, whatever order they were stored in', async () => {
      ownSet(['Dev', 'Stable']);
      serve();

      const { enabledChannels } = await catalog.browse('bge-official', ADMIN);

      expect(enabledChannels).toEqual(['stable', 'dev']);
    });
  });

  describe('a slug no source can have (#1101)', () => {
    // Postgres refuses a NUL byte in text. A path's `%00` is refused before
    // routing (#1504), so this is for a slug in a post's body or from a caller
    // outside HTTP.
    it.each(['bge\u0000official', 'BGE', 'a'])('answers %j not found without a query', async (slug) => {
      await expect(catalog.browse(slug, ADMIN)).rejects.toBeInstanceOf(PluginRegistrySourceNotFoundError);
      await expect(catalog.resolveRelease(slug, 'digest', '1.2.0')).rejects.toBeInstanceOf(
        PluginRegistrySourceNotFoundError,
      );
      expect(db.pluginRegistrySource.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('a source that is switched off (#1101)', () => {
    beforeEach(() => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(sourceRow({ enabled: false }) as never);
    });

    it('can still be browsed on its own, so an admin can look before switching it on', async () => {
      serve(entry('digest'));

      const { entries, source } = await catalog.browse('bge-official', ADMIN);

      expect(source.enabled).toBe(false);
      expect(entries.map((e) => e.entry.slug)).toEqual(['digest']);
    });

    it('installs nothing, and is not contacted for an install', async () => {
      serve(entry('digest'));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).rejects.toEqual(
        new PluginRegistrySourceDisabledError('bge-official'),
      );
      expect(client.fetchIndex).not.toHaveBeenCalled();
    });
  });

  // A slow registry holds a read open for up to 30 seconds, long enough for
  // another server admin to change the source meanwhile.
  describe('a source changed while an install read its index (#1101)', () => {
    const changedTo = (overrides: Record<string, unknown>) =>
      client.fetchIndex.mockResolvedValue({
        index: indexOf([entry('digest')]),
        skipped: [],
        source: sourceRow(overrides),
      });

    it('installs nothing from one switched off', async () => {
      changedTo({ enabled: false });

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).rejects.toEqual(
        new PluginRegistrySourceDisabledError('bge-official'),
      );
    });

    it('offers only what its new release channels allow', async () => {
      changedTo({ releaseChannels: ['Beta'] });

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.2.0')).rejects.toBeInstanceOf(
        PluginRegistryReleaseNotOfferedError,
      );
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.3.0-beta.2')).resolves.toMatchObject({
        channel: 'beta',
      });
    });
  });

  describe('browseAll (#1101)', () => {
    const rows = (...overrides: Record<string, unknown>[]) =>
      overrides.map((override, i) => sourceRow({ id: `src-${i}`, ...override }));

    const list = (...sources: ReturnType<typeof rows>) =>
      db.pluginRegistrySource.findMany.mockResolvedValue(sources as never);

    const read = (source: { slug: string }, ...entries: RegistryEntry[]) => ({
      kind: 'read',
      index: indexOf(entries),
      skipped: [],
      source,
    });

    const onBoth = entry('both', { releases: { stable: release('1.0.0'), beta: release('1.1.0') } });
    const betaOnly = entry('beta-only', { releases: { beta: release('2.0.0') } });

    it('reads the sources that are switched on, the official one first, then by name', async () => {
      list();

      await catalog.browseAll(ADMIN);

      expect(db.pluginRegistrySource.findMany).toHaveBeenCalledWith({
        where: { enabled: true },
        orderBy: [{ official: 'desc' }, { name: 'asc' }, { slug: 'asc' }],
      });
    });

    it("keeps only releases on each source's enabled channels, and leaves out an entry with none", async () => {
      const [a, b] = rows(
        { slug: 'registry-a', releaseChannels: ['Stable'] },
        { slug: 'registry-b', official: false, releaseChannels: ['Stable', 'Beta'] },
      );
      list(a, b);
      client.readSource.mockImplementation(async (source: { slug: string }) => read(source, onBoth, betaOnly));

      const [first, second] = await catalog.browseAll(ADMIN);

      expect(first).toMatchObject({ kind: 'read', source: a, enabledChannels: ['stable'] });
      expect(first).toHaveProperty('entries', [
        expect.objectContaining({
          newest: 'stable',
          releases: [{ channel: 'stable', enabled: true, release: release('1.0.0') }],
        }),
      ]);
      expect(second).toMatchObject({ kind: 'read', source: b, enabledChannels: ['stable', 'beta'] });
      expect(second.kind === 'read' && second.entries.map((e) => [e.entry.slug, e.releases.length])).toEqual([
        ['both', 2],
        ['beta-only', 1],
      ]);
    });

    it('takes the channels from the row each read returned, a failed one too (#1101)', async () => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }));
      client.readSource.mockImplementation(async (source: { slug: string }) => {
        const changed = { ...source, releaseChannels: ['Beta'] };

        return source.slug === 'registry-a'
          ? read(changed, onBoth)
          : {
              kind: 'failed',
              source: changed,
              error: new PluginRegistryUnreachableError(source.slug, 'timeout', null),
            };
      });

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes.map((o) => o.enabledChannels)).toEqual([['beta'], ['beta']]);
      expect(outcomes[0].kind === 'read' && outcomes[0].entries[0].releases.map((r) => r.channel)).toEqual(['beta']);
    });

    it.each(['read', 'failed'])('leaves out a source switched off while its index was %s (#1101)', async (kind) => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }));
      client.readSource.mockImplementation(async (source: { slug: string }) => {
        if (source.slug !== 'registry-b') {
          return read(source, onBoth);
        }

        const switchedOff = { ...source, enabled: false };

        return kind === 'read'
          ? read(switchedOff, onBoth)
          : {
              kind: 'failed',
              source: switchedOff,
              error: new PluginRegistryUnreachableError(source.slug, 'timeout', null),
            };
      });

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes.map((o) => o.source.slug)).toEqual(['registry-a']);
    });

    it('leaves out a source removed while its index was read (#1101)', async () => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }));
      client.readSource.mockImplementation(async (source: { slug: string }) =>
        source.slug === 'registry-b' ? { kind: 'removed' } : read(source, onBoth),
      );

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes.map((o) => o.source.slug)).toEqual(['registry-a']);
    });

    it('badges an entry official only for an official source', async () => {
      const [a, b] = rows({ slug: 'registry-a' }, { slug: 'registry-b', official: false });
      list(a, b);
      client.readSource.mockImplementation(async (source: { slug: string }) => read(source, entry('digest')));

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes.map((o) => o.kind === 'read' && o.entries[0].badge)).toEqual([true, false]);
    });

    it("reads the server's channel set once, however many sources there are", async () => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }, { slug: 'registry-c' }));
      client.readSource.mockImplementation(async (source: { slug: string }) => read(source));

      await catalog.browseAll(ADMIN);

      expect(db.systemSetting.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    });

    const readErrors: PluginRegistryReadError[] = [
      new PluginRegistryUnreachableError('registry-b', 'timeout', null),
      new PluginRegistryIndexMalformedError('registry-b', ['index is not an object']),
      new PluginRegistrySchemaUnsupportedError('registry-b', 2),
      new PluginRegistryIdentityMismatchError('registry-b', 'someone-else'),
    ];

    it.each(readErrors)('reports $name beside the other registries entries', async (error) => {
      const [a, b] = rows({ slug: 'registry-a' }, { slug: 'registry-b', releaseChannels: ['Beta'] });
      list(a, b);
      // The row as the client's failure write left it, not the one listed.
      const recorded = { ...b, lastFetchError: 'recorded' };
      client.readSource.mockImplementation(async (source: { slug: string }) =>
        source.slug === 'registry-b' ? { kind: 'failed', source: recorded, error } : read(source, entry('digest')),
      );

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes[0]).toMatchObject({ kind: 'read', source: a });
      expect(outcomes[1]).toEqual({ kind: 'failed', source: recorded, enabledChannels: ['beta'], error });
    });

    it('answers only failures when every registry fails', async () => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }));
      client.readSource.mockImplementation(async (source: { slug: string }) => ({
        kind: 'failed',
        source,
        error: new PluginRegistryUnreachableError(source.slug, 'unreachable', null),
      }));

      const outcomes = await catalog.browseAll(ADMIN);

      expect(outcomes.map((o) => o.kind)).toEqual(['failed', 'failed']);
    });

    it('lets an error that is not a read error reject the whole call', async () => {
      list(...rows({ slug: 'registry-a' }, { slug: 'registry-b' }));
      const broken = new Error('the database is down');
      client.readSource.mockRejectedValue(broken);

      await expect(catalog.browseAll(ADMIN)).rejects.toBe(broken);
    });

    it('starts no more reads once one has failed with something that is not a read error (#1101)', async () => {
      list(...rows(...Array.from({ length: 20 }, (_, i) => ({ slug: `registry-${i}` }))));
      const broken = new Error('the database is down');
      const open: Array<() => void> = [];
      client.readSource.mockImplementation((source: { slug: string }) =>
        source.slug === 'registry-0'
          ? Promise.reject(broken)
          : new Promise((resolve) => open.push(() => resolve(read(source)))),
      );

      await expect(catalog.browseAll(ADMIN)).rejects.toBe(broken);
      expect(client.readSource).toHaveBeenCalledTimes(8);

      for (const finish of [...open]) {
        finish();
      }

      await new Promise((resolve) => setImmediate(resolve));
      expect(client.readSource).toHaveBeenCalledTimes(8);
    });

    it('has no more than 8 registries open at once, and answers them in order', async () => {
      const sources = rows(...Array.from({ length: 20 }, (_, i) => ({ slug: `registry-${i}` })));
      list(...sources);
      let open = 0;
      let most = 0;
      client.readSource.mockImplementation(async (source: { slug: string }) => {
        open += 1;
        most = Math.max(most, open);
        await new Promise((resolve) => setImmediate(resolve));
        open -= 1;

        return read(source);
      });

      const outcomes = await catalog.browseAll(ADMIN);

      expect(most).toBe(8);
      expect(outcomes.map((o) => o.source.slug)).toEqual(sources.map((s) => s.slug));
    });

    it('refuses a caller who is not a server admin before reading anything', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(catalog.browseAll('user-1')).rejects.toBeInstanceOf(PluginInstallAuthorityError);
      expect(db.pluginRegistrySource.findMany).not.toHaveBeenCalled();
      expect(client.readSource).not.toHaveBeenCalled();
    });
  });

  describe('outOfUse (#1101)', () => {
    it.each([
      ['a source in use', { enabled: true }, null],
      ['a source switched off', { enabled: false }, { registrySlug: 'acme', state: 'switched_off' }],
      ['a source removed', null, { registrySlug: 'acme', state: 'removed' }],
    ])('answers for %s', async (_label, row, expected) => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(row as never);

      await expect(catalog.outOfUse('acme')).resolves.toEqual(expected);
      expect(db.pluginRegistrySource.findUnique).toHaveBeenCalledWith({
        where: { slug: 'acme' },
        select: { enabled: true },
      });
    });

    it('answers null without a query for what came from no registry', async () => {
      await expect(catalog.outOfUse(null)).resolves.toBeNull();
      expect(db.pluginRegistrySource.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('outOfUseAfterCommit (#1101)', () => {
    let error: jest.SpyInstance;

    beforeEach(() => {
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => error.mockRestore());

    it('answers what outOfUse does', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue({ enabled: false } as never);

      await expect(catalog.outOfUseAfterCommit('digest', 'acme')).resolves.toEqual({
        registrySlug: 'acme',
        state: 'switched_off',
      });
      expect(error).not.toHaveBeenCalled();
    });

    // Undefined, not null: null says the registry is in use, which nobody checked.
    it('answers undefined and logs the plugin when the registry cannot be read', async () => {
      db.pluginRegistrySource.findUnique.mockRejectedValue(new Error('the database is down'));

      await expect(catalog.outOfUseAfterCommit('digest', 'acme')).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(/'digest'.*'acme'.*the database is down/),
        expect.any(String),
      );
    });
  });

  describe('listSources', () => {
    it('lists the registry sources for a server admin, the official one first', async () => {
      db.pluginRegistrySource.findMany.mockResolvedValue([sourceRow()] as never);

      await expect(catalog.listSources(ADMIN)).resolves.toEqual([sourceRow()]);
      expect(db.pluginRegistrySource.findMany).toHaveBeenCalledWith({
        orderBy: [{ official: 'desc' }, { name: 'asc' }, { slug: 'asc' }],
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

    // One version can be on two channels with different files (#1101).
    it('takes the named channel, so Beta downloads the checksum Beta lists (#1101)', async () => {
      enable('stable', 'beta');
      const beta = { ...release('1.5.0', 'beta-build'), sha256: 'b'.repeat(64) };
      serve(entry('digest', { releases: { stable: release('1.5.0'), beta } }));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.5.0', 'beta')).resolves.toMatchObject({
        channel: 'beta',
        release: beta,
      });
      await expect(catalog.resolveRelease('bge-official', 'digest', '1.5.0')).resolves.toMatchObject({
        channel: 'stable',
        release: { sha256: SHA },
      });
    });

    it('refuses a named channel that is not enabled, though another channel has the version (#1101)', async () => {
      enable('stable');
      serve(entry('digest', { releases: { stable: release('1.5.0'), beta: release('1.5.0') } }));

      await expect(catalog.resolveRelease('bge-official', 'digest', '1.5.0', 'beta')).rejects.toBeInstanceOf(
        PluginRegistryReleaseNotOfferedError,
      );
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

  describe("a plugin's extra release channels (#1099)", () => {
    // The plugin as installed from registry `alpha`, holding Beta on top of the server's Stable.
    const installed = (overrides: Record<string, unknown> = {}) => ({
      slug: 'digest',
      registrySlug: 'alpha',
      uninstalledAt: null,
      extraReleaseChannels: ['Beta'],
      ...overrides,
    });
    const source = (slug: string) => sourceRow({ id: slug, slug, name: slug, official: false });

    beforeEach(() => {
      enable('stable');
      db.pluginRegistrySource.findUnique.mockImplementation((({ where }: { where: { slug: string } }) =>
        Promise.resolve(source(where.slug))) as never);
      serve(entry('digest'), entry('other'));
    });

    const resolveBeta = (registrySlug: string) => catalog.resolveRelease(registrySlug, 'digest', '1.3.0-beta.2');

    it('installs a release on one of them from the registry the plugin follows (#1099)', async () => {
      db.plugin.findUnique.mockResolvedValue(installed() as never);

      await expect(resolveBeta('alpha')).resolves.toMatchObject({ channel: 'beta' });
      expect(db.plugin.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { slug: 'digest' } }));
    });

    it('reads the plugin after the index, so a change made while the index was read counts (#1099)', async () => {
      const order: string[] = [];
      client.fetchIndex.mockImplementation(async (row: unknown) => {
        order.push('index');

        return { index: indexOf([entry('digest')]), skipped: [], source: row };
      });
      db.plugin.findUnique.mockImplementation((() => {
        order.push('plugin');

        return Promise.resolve(installed());
      }) as never);

      await resolveBeta('alpha');

      expect(order).toEqual(['index', 'plugin']);
    });

    it.each([
      ['the same slug in another registry', 'bravo', installed()],
      ['an uninstalled plugin', 'alpha', installed({ uninstalledAt: new Date(0) })],
      ['a plugin from no registry', 'alpha', installed({ registrySlug: null })],
      ['a plugin with no extra channel', 'alpha', installed({ extraReleaseChannels: [] })],
      ['a plugin that is not installed', 'alpha', null],
    ])('does not count them for %s (#1099)', async (_name, registrySlug, plugin) => {
      db.plugin.findUnique.mockResolvedValue(plugin as never);

      await expect(resolveBeta(registrySlug)).rejects.toBeInstanceOf(PluginRegistryReleaseNotOfferedError);
    });

    it("leaves the newest it names in a refusal to the plugin's channels (#1099)", async () => {
      db.plugin.findUnique.mockResolvedValue(installed() as never);

      await expect(catalog.resolveRelease('alpha', 'digest', '9.9.9')).rejects.toMatchObject({
        offeredVersion: '1.3.0-beta.2',
      });
    });

    const flags = (entries: { entry: { slug: string }; newest: string | null; releases: { enabled: boolean }[] }[]) =>
      entries.map((listed) => [listed.entry.slug, listed.newest, listed.releases.map((each) => each.enabled)]);

    it('marks them enabled for that plugin only, in a browse (#1099)', async () => {
      db.plugin.findMany.mockResolvedValue([installed()] as never);

      const browse = await catalog.browse('alpha', ADMIN);

      expect(flags(browse.entries)).toEqual([
        ['digest', 'beta', [true, true]],
        ['other', 'stable', [true, false]],
      ]);
      expect(browse.enabledChannels).toEqual(['stable']);
      expect(db.plugin.findMany).toHaveBeenCalledTimes(1);
      expect(db.plugin.findMany).toHaveBeenCalledWith({
        where: { registrySlug: { in: ['alpha'] }, uninstalledAt: null, extraReleaseChannels: { isEmpty: false } },
        select: { slug: true, registrySlug: true, extraReleaseChannels: true },
      });
    });

    it('marks them enabled in a read of every registry, for that slug in its own registry only (#1099)', async () => {
      db.pluginRegistrySource.findMany.mockResolvedValue([source('alpha'), source('bravo')] as never);
      db.plugin.findMany.mockResolvedValue([installed()] as never);
      client.readSource.mockImplementation(async (row: unknown) => ({
        kind: 'read',
        index: indexOf([entry('digest')]),
        skipped: [],
        source: row,
      }));

      const outcomes = await catalog.browseAll(ADMIN);

      expect(
        outcomes.map((outcome) => [
          outcome.source.slug,
          outcome.enabledChannels,
          outcome.kind === 'read' && flags(outcome.entries),
        ]),
      ).toEqual([
        ['alpha', ['stable'], [['digest', 'beta', [true, true]]]],
        ['bravo', ['stable'], [['digest', 'stable', [true]]]],
      ]);
      expect(db.plugin.findMany).toHaveBeenCalledTimes(1);
      expect(db.plugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ registrySlug: { in: ['alpha', 'bravo'] } }) }),
      );
    });
  });
});
