import { PluginReleaseChannel } from '@bge/database';
import { I18N_CATALOG_DIR } from '@bge/i18n';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KnownAdvisory, OfferSettings } from './release-offer';
import type { UpdateCheckRow } from './update-check-reading';
import {
  CLEARED_UPDATE_CHECK_RESULT,
  UPDATE_CHECK_PROBLEM_CODES,
  updateCheckReadingOf as readingOf,
} from './update-check-reading';

const CHECKED_AT = new Date('2026-12-27T10:00:00.000Z');

const row = (overrides: Partial<UpdateCheckRow> = {}): UpdateCheckRow => ({
  version: '1.2.0',
  registrySlug: 'community',
  updateCheckEnabled: true,
  extraReleaseChannels: [],
  lastUpdateCheckAt: CHECKED_AT,
  latestKnownVersion: '1.3.0',
  latestKnownChannel: PluginReleaseChannel.Stable,
  latestKnownUrl: 'https://example.test/acme.demo-sink-1.3.0.tgz',
  latestKnownSha256: 'b'.repeat(64),
  latestKnownRegistrySlug: 'community',
  latestKnownReleaseNotes: 'Fixes.',
  latestKnownBgeCompat: null,
  securityAdvisory: 'Fixes a leak.',
  knownAdvisories: [],
  updateCheckProblems: [],
  ...overrides,
});

const manifest = buildPluginManifest({ updateCheck: { url: 'https://updates.example.test:8443/acme.demo-sink.json' } });

const settings = (overrides: Partial<OfferSettings> = {}): OfferSettings => ({
  bgeVersion: '0.2.0',
  serverChannels: ['stable'],
  sources: new Map([['community', { slug: 'community', enabled: true, releaseChannels: [] }]]),
  ...overrides,
});

const registry = (overrides: { enabled?: boolean; releaseChannels?: PluginReleaseChannel[] }) =>
  settings({
    sources: new Map([['community', { slug: 'community', enabled: true, releaseChannels: [], ...overrides }]]),
  });

/** The reading of the row under the server's settings as they stand, for a server admin unless told otherwise. */
const updateCheckReadingOf = (
  stored: UpdateCheckRow,
  read: Parameters<typeof readingOf>[1],
  now = settings(),
  link: Parameters<typeof readingOf>[3] = 'whole',
) => readingOf(stored, read, now, link);

const advisory = (version: string, overrides: Partial<KnownAdvisory> = {}): KnownAdvisory => ({
  version,
  channel: PluginReleaseChannel.Stable,
  registrySlug: 'community',
  bgeCompat: null,
  securityAdvisory: 'Fixes a leak.',
  ...overrides,
});

const rowWith = (...knownAdvisories: KnownAdvisory[]) =>
  row({ knownAdvisories: knownAdvisories.map((known) => ({ ...known })) });

/** The catalog copy a message key names, or `undefined`. */
const catalogCopy = (key: string): unknown => {
  const catalog: unknown = JSON.parse(readFileSync(join(I18N_CATALOG_DIR, 'en', 'errors.json'), 'utf8'));

  return key
    .split('.')
    .slice(1)
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
};

describe('updateCheckReadingOf (#1099)', () => {
  it('reports the settings and the stored release that is newer than the plugin', () => {
    expect(updateCheckReadingOf(row({ extraReleaseChannels: [PluginReleaseChannel.Beta] }), manifest)).toEqual({
      enabled: true,
      extraReleaseChannels: [PluginReleaseChannel.Beta],
      authorHost: 'updates.example.test:8443',
      lastCheckedAt: CHECKED_AT,
      problems: [],
      available: {
        version: '1.3.0',
        channel: PluginReleaseChannel.Stable,
        registrySlug: 'community',
        url: null,
        sha256: 'b'.repeat(64),
        releaseNotes: 'Fixes.',
        securityAdvisory: 'Fixes a leak.',
      },
      advisories: [],
    });
  });

  // What the check found stays stored; whether it is still news is worked out
  // when read, so activating the found release leaves no stale notice.
  it.each([
    ['equal to', '1.3.0'],
    ['older than', '1.4.0'],
  ])('reports no available release when the stored one is %s the plugin version', (_relation, version) => {
    expect(updateCheckReadingOf(row({ version }), manifest).available).toBeNull();
  });

  it('reports no available release when the check has found none', () => {
    expect(updateCheckReadingOf(row({ ...CLEARED_UPDATE_CHECK_RESULT }), manifest)).toEqual(
      expect.objectContaining({ available: null, lastCheckedAt: null, problems: [] }),
    );
  });

  // As a string '1.10.0' sorts before '1.9.0' (#318).
  it('orders versions as semver does', () => {
    expect(
      updateCheckReadingOf(row({ version: '1.9.0', latestKnownVersion: '1.10.0' }), manifest).available?.version,
    ).toBe('1.10.0');
  });

  it('reports a release from the author with no registry, and leaves out what it lacks', () => {
    const reading = updateCheckReadingOf(
      row({ latestKnownRegistrySlug: null, latestKnownReleaseNotes: null, securityAdvisory: null }),
      manifest,
    );

    expect(reading.available).toEqual(
      expect.objectContaining({ registrySlug: null, releaseNotes: null, securityAdvisory: null }),
    );
  });

  it.each([
    ['a manifest that names no update address', buildPluginManifest()],
    ['a manifest that cannot be read', null],
  ])('names no author host for %s', (_label, stored) => {
    expect(updateCheckReadingOf(row(), stored).authorHost).toBeNull();
  });

  // A client announces the code and shows the message, so each code ships
  // with real copy.
  it.each(UPDATE_CHECK_PROBLEM_CODES)('gives %s a plain-language message of its own', (code) => {
    const { problems } = updateCheckReadingOf(row({ updateCheckProblems: [code] }), manifest);

    expect(problems).toHaveLength(1);
    expect(problems[0]?.code).toBe(code);

    const copy = catalogCopy(problems[0]?.message.key ?? '');
    expect(copy).toEqual(expect.any(String));
    expect(copy).not.toBe('');
  });

  it('leaves out a stored code it does not know, rather than failing the read', () => {
    const { problems } = updateCheckReadingOf(
      row({ updateCheckProblems: ['PLUGIN_UPDATE_CHECK_FROM_A_LATER_SERVER', 'PLUGIN_REGISTRY_REMOVED'] }),
      manifest,
    );

    expect(problems.map((problem) => problem.code)).toEqual(['PLUGIN_REGISTRY_REMOVED']);
  });

  describe("the release's link", () => {
    const authored = row({
      latestKnownRegistrySlug: null,
      latestKnownUrl: 'https://cdn.example.test/p.tgz?token=SECRET#part',
    });

    it("is the author's whole link for a server admin, who may post it", () => {
      expect(updateCheckReadingOf(authored, manifest).available?.url).toBe(
        'https://cdn.example.test/p.tgz?token=SECRET#part',
      );
    });

    it('leaves out the query and fragment for everyone else', () => {
      expect(updateCheckReadingOf(authored, manifest, settings(), 'recorded').available?.url).toBe(
        'https://cdn.example.test/p.tgz',
      );
    });

    it.each(['whole', 'recorded'] as const)("is left out for a registry's release, read %s", (link) => {
      const stored = row({ latestKnownUrl: 'https://cdn.example.test/p.tgz?token=SECRET' });

      expect(updateCheckReadingOf(stored, manifest, settings(), link).available?.url).toBeNull();
    });
  });

  // The server would refuse to install each of these, and its check says nothing about now.
  describe('a release the server would no longer install', () => {
    const beta = { latestKnownChannel: PluginReleaseChannel.Beta };

    it.each<[string, Partial<UpdateCheckRow>, OfferSettings]>([
      ["its channel left the server's set", beta, settings()],
      [
        "its channel left the registry's own set",
        beta,
        { ...registry({ releaseChannels: [PluginReleaseChannel.Stable] }), serverChannels: ['stable', 'beta'] },
      ],
      ['its registry was switched off', {}, registry({ enabled: false })],
      ['its registry was removed', {}, settings({ sources: new Map() })],
      ['the plugin left its registry', { registrySlug: null }, settings()],
      ['the server was upgraded past its bgeCompat', { latestKnownBgeCompat: '<0.2.0' }, settings()],
    ])('is not offered, and reads as not checked, once %s', (_label, overrides, now) => {
      expect(updateCheckReadingOf(row(overrides), manifest, now)).toMatchObject({
        available: null,
        lastCheckedAt: null,
      });
    });

    it.each<[string, Partial<UpdateCheckRow>, OfferSettings]>([
      ["the server's set", beta, settings({ serverChannels: ['stable', 'beta'] })],
      ["the registry's own set", beta, registry({ releaseChannels: [PluginReleaseChannel.Beta] })],
      ["the plugin's extra channels", { ...beta, extraReleaseChannels: [PluginReleaseChannel.Beta] }, settings()],
      ['a bgeCompat that includes this server', { latestKnownBgeCompat: '>=0.1.0' }, settings()],
    ])('is offered while it is allowed by %s', (_label, overrides, now) => {
      expect(updateCheckReadingOf(row(overrides), manifest, now).available?.version).toBe('1.3.0');
    });

    it("leaves an author's release alone when the registry is switched off", () => {
      const authored = row({ latestKnownRegistrySlug: null });

      expect(updateCheckReadingOf(authored, manifest, registry({ enabled: false })).available?.version).toBe('1.3.0');
    });

    it('keeps the time of the check when the plugin has reached the release', () => {
      expect(updateCheckReadingOf(row({ version: '1.3.0' }), manifest).lastCheckedAt).toEqual(CHECKED_AT);
    });
  });

  describe('the advisories', () => {
    it('lists each release that could be installed, newest first, the available one or not', () => {
      const { advisories } = updateCheckReadingOf(rowWith(advisory('1.2.1'), advisory('1.10.0')), manifest);

      expect(advisories).toEqual(
        ['1.10.0', '1.2.1'].map((version) => ({
          version,
          channel: PluginReleaseChannel.Stable,
          registrySlug: 'community',
          securityAdvisory: 'Fixes a leak.',
        })),
      );
    });

    it('leaves out one that is installed, not accepted, or not for this server', () => {
      const { advisories } = updateCheckReadingOf(
        rowWith(
          advisory('1.2.0'),
          advisory('1.2.1', { channel: PluginReleaseChannel.Beta }),
          advisory('1.2.2', { bgeCompat: '<0.2.0' }),
          advisory('1.2.3', { registrySlug: 'elsewhere' }),
        ),
        manifest,
      );

      expect(advisories).toEqual([]);
    });

    it("lists one that two sources give once, by the author's copy when the registry is switched off", () => {
      const stored = rowWith(advisory('1.3.0'), advisory('1.3.0', { registrySlug: null }));
      const sourcesIn = (now: OfferSettings) =>
        updateCheckReadingOf(stored, manifest, now).advisories.map(({ registrySlug }) => registrySlug);

      expect(sourcesIn(settings())).toEqual(['community']);
      expect(sourcesIn(registry({ enabled: false }))).toEqual([null]);
    });

    it('leaves out a stored one it cannot read, rather than failing the read', () => {
      const stored = row({ knownAdvisories: [{ version: 3 }, { ...advisory('1.2.1') }] });

      expect(updateCheckReadingOf(stored, manifest).advisories.map(({ version }) => version)).toEqual(['1.2.1']);
      expect(updateCheckReadingOf(row({ knownAdvisories: 'nonsense' }), manifest).advisories).toEqual([]);
    });
  });
});
