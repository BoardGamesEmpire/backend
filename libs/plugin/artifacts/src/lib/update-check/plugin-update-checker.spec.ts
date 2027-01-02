import type { DatabaseService, Plugin, PluginRegistrySource } from '@bge/database';
import { PluginCategory, PluginReleaseChannel, PluginScope } from '@bge/database';
import type { PluginModuleOptions } from '@bge/plugin';
import { buildPluginModuleOptions, PluginUpdateCheckCompletedEvent } from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { RegistryEntry, RegistrySkip } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginRegistryClient, PluginRegistryReadOutcome } from '../registry/plugin-registry.client';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistryUnreachableError,
} from '../registry/registry.errors';
import type { PluginAdvisoryNotifier } from './plugin-advisory-notifier';
import type { PluginAuthorAnswer, PluginAuthorClient } from './plugin-author.client';
import { applyGuardedUpdate } from './plugin-row.fixture';
import { PluginUpdateChecker, RegistryReads } from './plugin-update-checker';

const INSTALLED_AT = new Date('2026-12-01T00:00:00.000Z');
const CHECKED_BEFORE = new Date('2026-12-26T10:00:00.000Z');
const STAMP = new Date('2026-12-27T10:00:00.000Z');
const AUTHOR_URL = 'https://updates.example.test/acme.demo-sink.json';
const SHA = 'a'.repeat(64);

const manifest = buildPluginManifest();
const authoredManifest = buildPluginManifest({ updateCheck: { url: AUTHOR_URL } });

const release = (version: string, overrides: Record<string, unknown> = {}) => ({
  version,
  tarballUrl: `https://example.test/acme.demo-sink-${version}.tgz`,
  sha256: SHA,
  ...overrides,
});

const pluginRow = (overrides: Partial<Plugin> = {}): Plugin =>
  ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    manifestJson: manifest,
    installedSha256: 'f'.repeat(64),
    installedAt: INSTALLED_AT,
    registrySlug: 'community',
    uninstalledAt: null,
    updateCheckEnabled: true,
    extraReleaseChannels: [],
    lastUpdateCheckAt: STAMP,
    latestKnownVersion: null,
    latestKnownChannel: null,
    latestKnownUrl: null,
    latestKnownSha256: null,
    latestKnownRegistrySlug: null,
    latestKnownReleaseNotes: null,
    latestKnownBgeCompat: null,
    securityAdvisory: null,
    knownAdvisories: [],
    updateCheckProblems: [],
    ...overrides,
  }) as Plugin;

/** A row holding what an earlier check found in the registry. */
const rowWithFound = (overrides: Partial<Plugin> = {}): Plugin =>
  pluginRow({
    latestKnownVersion: '1.3.0',
    latestKnownChannel: PluginReleaseChannel.Stable,
    latestKnownUrl: release('1.3.0').tarballUrl,
    latestKnownSha256: SHA,
    latestKnownRegistrySlug: 'community',
    securityAdvisory: 'Fixes a leak.',
    knownAdvisories: [
      {
        version: '1.3.0',
        channel: overrides.latestKnownChannel ?? PluginReleaseChannel.Stable,
        registrySlug: overrides.latestKnownRegistrySlug === undefined ? 'community' : overrides.latestKnownRegistrySlug,
        bgeCompat: null,
        securityAdvisory: 'Fixes a leak.',
      },
    ],
    ...overrides,
  });

const sourceRow = (overrides: Partial<PluginRegistrySource> = {}): PluginRegistrySource => ({
  id: 'src-1',
  slug: 'community',
  name: 'Community',
  indexUrl: 'https://registry.example.test/index.json',
  official: false,
  enabled: true,
  releaseChannels: [],
  addedById: null,
  registrySchemaVersion: 1,
  lastFetchedAt: null,
  lastFetchError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

const entry = (releases: RegistryEntry['releases'], slug = 'acme.demo-sink') =>
  ({ slug, releases }) as unknown as RegistryEntry;

describe('PluginUpdateChecker (#1099)', () => {
  const options = buildPluginModuleOptions();

  let db: MockDatabaseService;
  let row: Plugin;
  let source: PluginRegistrySource | null;
  let readSource: jest.Mock<Promise<PluginRegistryReadOutcome>, [PluginRegistrySource]>;
  let ask: jest.Mock<Promise<PluginAuthorAnswer>, [string, string]>;
  let emit: jest.Mock;
  let notify: jest.Mock;
  let checker: PluginUpdateChecker;
  let warn: jest.SpyInstance;

  const listing = (
    entries: RegistryEntry[],
    from = source ?? sourceRow(),
    skipped: RegistrySkip[] = [],
  ): PluginRegistryReadOutcome => ({
    kind: 'read',
    source: from,
    index: { registrySchemaVersion: 1, slug: from.slug, name: from.name, entries },
    skipped,
  });
  const offers = (releases: RegistryEntry['releases']) => readSource.mockResolvedValue(listing([entry(releases)]));
  const failsWith = (error: Extract<PluginRegistryReadOutcome, { kind: 'failed' }>['error']) =>
    readSource.mockResolvedValue({ kind: 'failed', source: source ?? sourceRow(), error });
  const authorAnswers = (
    releases: Extract<PluginAuthorAnswer, { kind: 'read' }>['releases'],
    unreadable: Extract<PluginAuthorAnswer, { kind: 'read' }>['unreadable'] = [],
  ) => ask.mockResolvedValue({ kind: 'read', releases, unreadable });
  const authorFails = (problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED' | 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE') =>
    ask.mockResolvedValue({ kind: 'failed', problem });

  beforeEach(() => {
    row = pluginRow();
    source = sourceRow();
    db = createMockDatabaseService();
    db.plugin.updateMany.mockImplementation(((args: { data: object; where: object }) =>
      Promise.resolve(applyGuardedUpdate(row, args))) as never);
    db.pluginRegistrySource.findUnique.mockImplementation((() => Promise.resolve(source)) as never);
    db.systemSetting.findUniqueOrThrow.mockResolvedValue({
      pluginReleaseChannels: [PluginReleaseChannel.Stable],
    } as never);

    readSource = jest.fn();
    offers({ stable: release('1.3.0') });
    ask = jest.fn();
    authorAnswers({ stable: release('1.3.0') });
    emit = jest.fn();
    notify = jest.fn().mockResolvedValue(undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    checker = new PluginUpdateChecker(
      db as unknown as DatabaseService,
      { ask } as unknown as PluginAuthorClient,
      { emit } as unknown as EventEmitter2,
      { notify } as unknown as PluginAdvisoryNotifier,
      options as PluginModuleOptions,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const reads = () => new RegistryReads({ readSource } as unknown as PluginRegistryClient);
  /** A check of the row as it stands, the claim's stamp on it. */
  const check = (checkedBefore: Date | null = CHECKED_BEFORE, run = reads()) =>
    checker.check({ ...row }, checkedBefore, run);
  const events = () => emit.mock.calls.map(([, event]) => event as PluginUpdateCheckCompletedEvent);
  const logged = () => warn.mock.calls.map(([line]) => String(line)).join('\n');

  describe('what it saves', () => {
    it("saves the registry's newer release and clears earlier problems", async () => {
      row = pluginRow({ updateCheckProblems: ['PLUGIN_REGISTRY_UNREACHABLE'] });
      offers({ stable: release('1.3.0', { releaseNotes: 'Fixes.', securityAdvisory: 'Fixes a leak.' }) });

      await expect(check()).resolves.toBe('saved');

      expect(row).toEqual(
        expect.objectContaining({
          latestKnownVersion: '1.3.0',
          latestKnownChannel: PluginReleaseChannel.Stable,
          latestKnownUrl: 'https://example.test/acme.demo-sink-1.3.0.tgz',
          latestKnownSha256: SHA,
          latestKnownRegistrySlug: 'community',
          latestKnownReleaseNotes: 'Fixes.',
          securityAdvisory: 'Fixes a leak.',
          updateCheckProblems: [],
          lastUpdateCheckAt: STAMP,
        }),
      );
    });

    it('clears what it found before when nothing newer is offered any more', async () => {
      row = rowWithFound();
      offers({ stable: release('1.2.0') });

      await check();

      expect(row).toEqual(
        expect.objectContaining({ latestKnownVersion: null, latestKnownUrl: null, securityAdvisory: null }),
      );
    });

    it('asks the author too, and saves the newer of the two', async () => {
      row = pluginRow({ manifestJson: authoredManifest as never });
      authorAnswers({ stable: release('1.4.0') });

      await check();

      expect(ask).toHaveBeenCalledWith(AUTHOR_URL, 'acme.demo-sink');
      expect(row.latestKnownVersion).toBe('1.4.0');
      expect(row.latestKnownRegistrySlug).toBeNull();
    });

    it('lets the registry win a tie with the author', async () => {
      row = pluginRow({ manifestJson: authoredManifest as never });

      await check();

      expect(row.latestKnownRegistrySlug).toBe('community');
    });

    it.each([
      ['its extra channels', { extraReleaseChannels: [PluginReleaseChannel.Beta] }, {}, '1.4.0'],
      ["its registry source's own set", {}, { releaseChannels: [PluginReleaseChannel.Beta] }, '1.4.0'],
      ["the server's set alone", {}, {}, '1.3.0'],
    ])('accepts the channels of %s', async (_label, pluginOverrides, sourceOverrides, expected) => {
      row = pluginRow(pluginOverrides);
      source = sourceRow(sourceOverrides);
      offers({ stable: release('1.3.0'), beta: release('1.4.0') });

      await check();

      expect(row.latestKnownVersion).toBe(expected);
    });

    // The registry can only be asked once it answers; the stored release has to carry its own range.
    it('keeps the BGE range of what it found, and stops keeping the release on a server outside it', async () => {
      offers({ stable: release('1.3.0', { bgeCompat: `<=${options.bgeVersion}`, securityAdvisory: 'Fixes a leak.' }) });
      await check();
      expect(row.latestKnownBgeCompat).toBe(`<=${options.bgeVersion}`);

      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));
      await check();
      expect(row.latestKnownVersion).toBe('1.3.0');

      notify.mockClear();
      row = { ...row, latestKnownBgeCompat: '>=99.0.0', knownAdvisories: [] };
      await check();
      expect(row).toEqual(expect.objectContaining({ latestKnownVersion: null, knownAdvisories: [] }));
      expect(notify).not.toHaveBeenCalled();
    });

    it("uses the server's set and the plugin's extras for one that came from no registry", async () => {
      row = pluginRow({
        registrySlug: null,
        manifestJson: authoredManifest as never,
        extraReleaseChannels: [PluginReleaseChannel.Beta],
      });
      authorAnswers({ stable: release('1.3.0'), beta: release('1.4.0') });

      await check();

      expect(row.latestKnownVersion).toBe('1.4.0');
      expect(row.latestKnownChannel).toBe(PluginReleaseChannel.Beta);
      expect(readSource).not.toHaveBeenCalled();
    });

    it('skips and logs a release whose bgeCompat excludes this server, with its text quoted', async () => {
      offers({ stable: release('1.3.0', { bgeCompat: '>=99.0.0' }) });

      await check();

      expect(row.latestKnownVersion).toBeNull();
      expect(logged()).toContain(quoteUntrustedText('>=99.0.0'));
      expect(logged()).not.toContain('https://example.test');
    });
  });

  describe('problems', () => {
    const problemsAfter = async () => {
      await check();

      return row.updateCheckProblems;
    };

    it('NO_SOURCE when there is neither a registry nor an update address', async () => {
      row = pluginRow({ registrySlug: null });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_UPDATE_CHECK_NO_SOURCE']);
    });

    it('MANIFEST_UNREADABLE for a stored manifest it cannot read, asking only the registry', async () => {
      row = pluginRow({ manifestJson: { nonsense: true } });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_UPDATE_CHECK_MANIFEST_UNREADABLE']);
      expect(row.latestKnownVersion).toBe('1.3.0');
      expect(ask).not.toHaveBeenCalled();
    });

    it('REMOVED when the registry is gone', async () => {
      source = null;

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_REMOVED']);
      expect(readSource).not.toHaveBeenCalled();
    });

    it('REMOVED when the registry is removed while it is read', async () => {
      readSource.mockResolvedValue({ kind: 'removed' });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_REMOVED']);
    });

    it('SWITCHED_OFF, without reading it, for a registry that is switched off', async () => {
      source = sourceRow({ enabled: false });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_SWITCHED_OFF']);
      expect(readSource).not.toHaveBeenCalled();
    });

    it('SWITCHED_OFF for a registry switched off while it was read', async () => {
      readSource.mockImplementation((from) => {
        source = sourceRow({ enabled: false });

        return Promise.resolve(listing([entry({ stable: release('1.3.0') })], from));
      });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_SWITCHED_OFF']);
      expect(row.latestKnownVersion).toBeNull();
    });

    it('ENTRY_NOT_FOUND when the index no longer lists the plugin', async () => {
      readSource.mockResolvedValue(listing([entry({ stable: release('1.3.0') }, 'another-plugin')]));

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_ENTRY_NOT_FOUND']);
    });

    it.each([
      ['PLUGIN_REGISTRY_UNREACHABLE', new PluginRegistryUnreachableError('community', 'unreachable', null)],
      ['PLUGIN_REGISTRY_INDEX_MALFORMED', new PluginRegistryIndexMalformedError('community', ['not an index'])],
      ['PLUGIN_REGISTRY_IDENTITY_MISMATCH', new PluginRegistryIdentityMismatchError('community', 'another')],
      ['PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED', new PluginRegistrySchemaUnsupportedError('community', 9)],
    ])('%s for a registry that cannot be read', async (code, error) => {
      failsWith(error);

      await expect(problemsAfter()).resolves.toEqual([code]);
    });

    it.each(['PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE', 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED'] as const)(
      "%s for the author, keeping the registry's answer",
      async (problem) => {
        row = pluginRow({ manifestJson: authoredManifest as never });
        authorFails(problem);

        await expect(problemsAfter()).resolves.toEqual([problem]);
        expect(row.latestKnownVersion).toBe('1.3.0');
      },
    );

    it("keeps the author's answer when the registry fails", async () => {
      row = pluginRow({ manifestJson: authoredManifest as never });
      failsWith(new PluginRegistryUnreachableError('community', 'timeout', null));
      authorAnswers({ stable: release('1.4.0') });

      await expect(problemsAfter()).resolves.toEqual(['PLUGIN_REGISTRY_UNREACHABLE']);
      expect(row.latestKnownVersion).toBe('1.4.0');
    });
  });

  // So one failed request doesn't make a known security fix disappear.
  describe('a release kept from a source that cannot be read', () => {
    it("keeps the registry's release and advisory while the registry is unreachable", async () => {
      row = rowWithFound();
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));

      await check();

      expect(row).toEqual(
        expect.objectContaining({
          latestKnownVersion: '1.3.0',
          securityAdvisory: 'Fixes a leak.',
          updateCheckProblems: ['PLUGIN_REGISTRY_UNREACHABLE'],
        }),
      );
    });

    // Equal versions: the kept release stands where the registry's would, so
    // the registry still wins the tie and its advisory stays.
    it("keeps it over the author's release of the same version", async () => {
      row = rowWithFound({ manifestJson: authoredManifest as never });
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));

      await check();

      expect(row.securityAdvisory).toBe('Fixes a leak.');
      expect(row.latestKnownRegistrySlug).toBe('community');
      expect(events()).toHaveLength(0);
    });

    it.each([
      ['switched off', () => (source = sourceRow({ enabled: false }))],
      ['removed', () => (source = null)],
    ])('drops it when the registry is %s', async (_label, arrange) => {
      row = rowWithFound();
      arrange();

      await check();

      expect(row.latestKnownVersion).toBeNull();
      expect(row.securityAdvisory).toBeNull();
    });

    it("keeps the author's release while the author's address cannot be read", async () => {
      row = rowWithFound({ manifestJson: authoredManifest as never, latestKnownRegistrySlug: null });
      offers({ stable: release('1.2.0') });
      authorFails('PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED');

      await check();

      expect(row.securityAdvisory).toBe('Fixes a leak.');
    });

    it("keeps the author's release while the stored manifest cannot be read", async () => {
      row = rowWithFound({ manifestJson: { nonsense: true }, latestKnownRegistrySlug: null });
      offers({ stable: release('1.2.0') });

      await check();

      expect(row.securityAdvisory).toBe('Fixes a leak.');
    });

    it('drops a release kept from another registry than the one the plugin follows now', async () => {
      row = rowWithFound({ latestKnownRegistrySlug: 'elsewhere' });
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));

      await check();

      expect(row.latestKnownVersion).toBeNull();
    });

    it('does not keep a release on a channel the plugin no longer accepts', async () => {
      row = rowWithFound({ latestKnownChannel: PluginReleaseChannel.Beta });
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));

      await check();

      expect(row.latestKnownVersion).toBeNull();
    });
  });

  // Part of an answer can't be read: that is never "no newer version".
  describe('a release the server cannot read', () => {
    const skippedRelease = (
      channel: string,
      reason: 'malformed' | 'unknown-channel' | 'version-not-canonical' = 'malformed',
      slug = 'acme.demo-sink',
    ): RegistrySkip => ({ kind: 'release', slug, channel, reason });
    const skippedEntry = (slug: string): RegistrySkip => ({ kind: 'entry', position: 0, slug, issues: ['bad'] });
    const lists = (releases: RegistryEntry['releases'] | null, ...skipped: RegistrySkip[]) =>
      readSource.mockResolvedValue(listing(releases === null ? [] : [entry(releases)], source ?? sourceRow(), skipped));
    const beta = { extraReleaseChannels: [PluginReleaseChannel.Beta] };
    const kept = { latestKnownVersion: '1.3.0', securityAdvisory: 'Fixes a leak.' };
    const dropped = { latestKnownVersion: null, securityAdvisory: null };

    it("reports a registry's unreadable entry as that, and keeps the release it gave before", async () => {
      row = rowWithFound();
      lists(null, skippedEntry('acme.demo-sink'));

      await check();

      expect(row).toEqual(
        expect.objectContaining({ ...kept, updateCheckProblems: ['PLUGIN_REGISTRY_INDEX_MALFORMED'] }),
      );
    });

    it("says the registry no longer lists the plugin when the unreadable entry is another's", async () => {
      row = rowWithFound();
      lists(null, skippedEntry('another-plugin'));

      await check();

      expect(row).toEqual(
        expect.objectContaining({ ...dropped, updateCheckProblems: ['PLUGIN_REGISTRY_ENTRY_NOT_FOUND'] }),
      );
    });

    it.each(['malformed', 'version-not-canonical'] as const)(
      'keeps the release stored for a channel whose release is %s',
      async (reason) => {
        row = rowWithFound();
        lists({}, skippedRelease('stable', reason));

        await check();

        expect(row).toEqual(
          expect.objectContaining({ ...kept, updateCheckProblems: ['PLUGIN_REGISTRY_INDEX_MALFORMED'] }),
        );
      },
    );

    it('still offers what it can read on another channel', async () => {
      row = pluginRow(beta);
      lists({ beta: release('1.4.0') }, skippedRelease('stable'));

      await check();

      expect(row).toEqual(
        expect.objectContaining({
          latestKnownVersion: '1.4.0',
          updateCheckProblems: ['PLUGIN_REGISTRY_INDEX_MALFORMED'],
        }),
      );
    });

    it('drops a release stored for a channel that was read', async () => {
      row = rowWithFound(beta);
      lists({ stable: release('1.2.0') }, skippedRelease('beta'));

      await check();

      expect(row).toEqual(expect.objectContaining(dropped));
    });

    it("drops the author's stored release for a registry's unreadable one", async () => {
      row = rowWithFound({ latestKnownRegistrySlug: null });
      lists({}, skippedRelease('stable'));

      await check();

      expect(row).toEqual(expect.objectContaining(dropped));
    });

    it.each([
      ['a channel the plugin does not accept', skippedRelease('beta')],
      ['an unknown channel', skippedRelease('nightly', 'unknown-channel')],
      ["another plugin's entry", skippedRelease('stable', 'malformed', 'another-plugin')],
    ])('reports no problem for %s', async (_label, skip) => {
      lists({ stable: release('1.3.0') }, skip);

      await check();

      expect(row.updateCheckProblems).toEqual([]);
    });

    describe("from the plugin's author", () => {
      const authoredRow = () =>
        rowWithFound({
          ...beta,
          manifestJson: authoredManifest as never,
          registrySlug: null,
          latestKnownRegistrySlug: null,
        });

      it('reports it, keeping the release stored for that channel and offering the others', async () => {
        row = authoredRow();
        authorAnswers({ beta: release('1.2.5') }, ['stable']);

        await check();

        expect(row).toEqual(
          expect.objectContaining({ ...kept, updateCheckProblems: ['PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED'] }),
        );
      });

      it('drops a release stored for a channel that was read', async () => {
        row = authoredRow();
        authorAnswers({ stable: release('1.2.0') }, ['beta']);

        await check();

        expect(row).toEqual(
          expect.objectContaining({ ...dropped, updateCheckProblems: ['PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED'] }),
        );
      });

      it('reports no problem for a channel the plugin does not accept', async () => {
        row = pluginRow({ registrySlug: null, manifestJson: authoredManifest as never });
        authorAnswers({ stable: release('1.3.0') }, ['dev']);

        await check();

        expect(row.updateCheckProblems).toEqual([]);
      });
    });
  });

  describe('the event', () => {
    it('is raised once when the version found changes, with the check before and after', async () => {
      row = pluginRow();

      await check();

      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0]?.[0]).toBe(PluginUpdateCheckCompletedEvent.eventName);
      const [event] = events();
      expect(event?.updateAvailable).toBe(true);
      expect(event?.before).toEqual({
        id: 'plugin-1',
        slug: 'acme.demo-sink',
        lastUpdateCheckAt: CHECKED_BEFORE,
        latestKnownVersion: null,
        latestKnownChannel: null,
        securityAdvisory: null,
        knownAdvisories: [],
      });
      expect(event?.after).toEqual({
        id: 'plugin-1',
        slug: 'acme.demo-sink',
        lastUpdateCheckAt: STAMP,
        latestKnownVersion: '1.3.0',
        latestKnownChannel: PluginReleaseChannel.Stable,
        securityAdvisory: null,
        knownAdvisories: [],
      });
    });

    it('is raised when only the advisory changes', async () => {
      row = rowWithFound({ securityAdvisory: null, knownAdvisories: [] });
      offers({ stable: release('1.3.0', { securityAdvisory: 'Fixes a leak.' }) });

      await check();

      expect(events()).toHaveLength(1);
    });

    it('is raised when only the advisory of a release that is not offered changes', async () => {
      row = pluginRow({ extraReleaseChannels: [PluginReleaseChannel.Beta] });
      offers({ stable: release('1.2.1'), beta: release('1.3.0-beta.1') });
      await check();
      emit.mockClear();
      offers({ stable: release('1.2.1', { securityAdvisory: 'Fixes a leak.' }), beta: release('1.3.0-beta.1') });

      await check();
      await check();

      expect(events()).toHaveLength(1);
      expect(events()[0]?.after.knownAdvisories).toEqual([expect.objectContaining({ version: '1.2.1' })]);
    });

    it('is raised with nothing available when what was found is gone', async () => {
      row = rowWithFound();
      offers({ stable: release('1.2.0') });

      await check();

      expect(events()[0]?.updateAvailable).toBe(false);
    });

    it('is not raised for the same result, or for a changed problem alone', async () => {
      row = rowWithFound({ securityAdvisory: null, knownAdvisories: [] });

      await check();
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));
      await check();

      expect(emit).not.toHaveBeenCalled();
      expect(row.updateCheckProblems).toEqual(['PLUGIN_REGISTRY_UNREACHABLE']);
    });
  });

  describe('telling the server admins', () => {
    const advised = { stable: release('1.3.0', { securityAdvisory: 'Fixes a leak.' }) };

    beforeEach(() => authorAnswers({}));

    const LEAK = {
      version: '1.3.0',
      channel: PluginReleaseChannel.Stable,
      registrySlug: 'community',
      bgeCompat: null,
      securityAdvisory: 'Fixes a leak.',
    };

    it('passes a newly found advisory to the notifier, after the event', async () => {
      offers(advised);

      await check();

      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ slug: 'acme.demo-sink' }), [LEAK]);
      expect(emit.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0] as number);
    });

    it.each([
      ['the same release again', () => offers(advised)],
      [
        'the release kept while the registry is unreachable',
        () => failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null)),
      ],
    ])('passes %s, with no event, so an admin a failed write missed is told', async (_name, arrange) => {
      row = rowWithFound();
      arrange();

      await check();

      expect(emit).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ slug: 'acme.demo-sink' }), [LEAK]);
    });

    it('passes the advisory of a release that a newer one is offered over, and stores it with no link', async () => {
      row = pluginRow({ extraReleaseChannels: [PluginReleaseChannel.Beta] });
      offers({
        stable: release('1.2.1', { securityAdvisory: 'Fixes a leak.' }),
        beta: release('1.3.0-beta.1'),
      });

      await check();

      const known = [{ ...LEAK, version: '1.2.1' }];
      expect(row).toEqual(
        expect.objectContaining({
          latestKnownVersion: '1.3.0-beta.1',
          securityAdvisory: null,
          knownAdvisories: known,
        }),
      );
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ slug: 'acme.demo-sink' }), known);
    });

    it('keeps that advisory while its registry is unreachable, and drops it when the registry is switched off', async () => {
      const known = [{ ...LEAK, version: '1.2.1' }];
      row = pluginRow({ knownAdvisories: known });
      failsWith(new PluginRegistryUnreachableError('community', 'unreachable', null));

      await check();
      expect(row.knownAdvisories).toEqual(known);

      source = sourceRow({ enabled: false });
      await check();
      expect(row.knownAdvisories).toEqual([]);
    });

    it("stores the registry's and the author's copy of one advisory, and a second copy raises no event", async () => {
      row = pluginRow({ manifestJson: authoredManifest as never });
      offers(advised);

      await check();
      authorAnswers(advised);
      emit.mockClear();
      await check();

      expect(row.knownAdvisories).toEqual([LEAK, { ...LEAK, registrySlug: null }]);
      expect(emit).not.toHaveBeenCalled();
    });

    it('says nothing when no newer release is found', async () => {
      row = rowWithFound();
      offers({ stable: release('1.2.0', { securityAdvisory: 'Fixes a leak.' }) });

      await check();

      expect(notify).not.toHaveBeenCalled();
    });

    it('says nothing for a check that saved nothing', async () => {
      offers(advised);
      const read = { ...row };
      row.lastUpdateCheckAt = new Date('2026-12-27T11:00:00.000Z');

      await checker.check(read, CHECKED_BEFORE, reads());

      expect(notify).not.toHaveBeenCalled();
    });
  });

  // The write lands only while the plugin is as the check read it.
  describe('a check the plugin moved on from', () => {
    /** The row changes while the registry is being read. */
    const meanwhile = (change: () => void) =>
      readSource.mockImplementation((from) => {
        change();

        return Promise.resolve(listing([entry({ stable: release('1.3.0') })], from));
      });

    it.each<[string, Partial<Plugin>]>([
      ['an update was activated', { version: '1.3.0', installedSha256: 'e'.repeat(64) }],
      ['it was reinstalled', { installedAt: new Date('2026-12-27T09:00:00.000Z') }],
      ['its extra channels changed', { extraReleaseChannels: [PluginReleaseChannel.Beta] }],
      ['it was uninstalled', { uninstalledAt: new Date('2026-12-27T09:00:00.000Z') }],
    ])('saves and announces nothing when %s during the check', async (_label, change) => {
      meanwhile(() => Object.assign(row, change));

      await expect(check()).resolves.toBe('superseded');

      expect(row.latestKnownVersion).toBeNull();
      expect(emit).not.toHaveBeenCalled();
    });

    it('leaves the plugin due again', async () => {
      meanwhile(() => Object.assign(row, { installedSha256: 'e'.repeat(64) }));

      await check();

      expect(row.lastUpdateCheckAt).toBeNull();
    });

    it("leaves another check's later claim alone", async () => {
      const later = new Date('2026-12-27T10:00:01.000Z');
      meanwhile(() => Object.assign(row, { lastUpdateCheckAt: later }));

      await expect(check()).resolves.toBe('superseded');

      expect(row.lastUpdateCheckAt).toEqual(later);
    });
  });

  it('reads a registry once for two plugins of one run', async () => {
    readSource.mockResolvedValue(
      listing([entry({ stable: release('1.3.0') }), entry({ stable: release('1.3.0') }, 'demo-two')]),
    );
    const run = reads();

    await check(CHECKED_BEFORE, run);
    row = pluginRow({ id: 'plugin-2', slug: 'demo-two' });
    await check(CHECKED_BEFORE, run);

    expect(readSource).toHaveBeenCalledTimes(1);
    expect(row.latestKnownVersion).toBe('1.3.0');
  });

  // The run keeps the index, not the registry source's settings.
  it('judges a later plugin of one run by the release channels its registry has by then', async () => {
    const beta = { beta: release('1.3.0', { securityAdvisory: 'Fixes a leak.' }) };
    source = sourceRow({ releaseChannels: [PluginReleaseChannel.Beta] });
    readSource.mockResolvedValue(listing([entry(beta), entry(beta, 'demo-two')]));
    authorAnswers({});
    const run = reads();

    await check(CHECKED_BEFORE, run);
    expect(row.latestKnownVersion).toBe('1.3.0');
    notify.mockClear();

    source = sourceRow({ releaseChannels: [PluginReleaseChannel.Stable] });
    row = pluginRow({ id: 'plugin-2', slug: 'demo-two' });
    await check(CHECKED_BEFORE, run);

    expect(readSource).toHaveBeenCalledTimes(1);
    expect(row.latestKnownVersion).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });
});
