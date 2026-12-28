import { PluginReleaseChannel } from '@bge/database';
import { I18N_CATALOG_DIR } from '@bge/i18n';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateCheckRow } from './update-check-reading';
import { CLEARED_UPDATE_CHECK_RESULT, UPDATE_CHECK_PROBLEM_CODES, updateCheckReadingOf } from './update-check-reading';

const CHECKED_AT = new Date('2026-12-27T10:00:00.000Z');

const row = (overrides: Partial<UpdateCheckRow> = {}): UpdateCheckRow => ({
  version: '1.2.0',
  updateCheckEnabled: true,
  extraReleaseChannels: [],
  lastUpdateCheckAt: CHECKED_AT,
  latestKnownVersion: '1.3.0',
  latestKnownChannel: PluginReleaseChannel.Stable,
  latestKnownUrl: 'https://example.test/demo-sink-1.3.0.tgz',
  latestKnownSha256: 'b'.repeat(64),
  latestKnownRegistrySlug: 'community',
  latestKnownReleaseNotes: 'Fixes.',
  securityAdvisory: 'Fixes a leak.',
  updateCheckProblems: [],
  ...overrides,
});

const manifest = buildPluginManifest({ updateCheck: { url: 'https://updates.example.test:8443/demo-sink.json' } });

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
        url: 'https://example.test/demo-sink-1.3.0.tgz',
        sha256: 'b'.repeat(64),
        releaseNotes: 'Fixes.',
        securityAdvisory: 'Fixes a leak.',
      },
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
});
