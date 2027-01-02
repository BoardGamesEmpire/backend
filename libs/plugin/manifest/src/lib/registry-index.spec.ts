import type { PluginReleaseChannelValue } from './constants.js';
import type { RegistryEntry, RegistryRelease } from './registry-index.js';
import { entryChannels, listedReleases, offeredRelease, parseRegistryIndex } from './registry-index.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const rawRelease = (version: string, sha256 = SHA_A) => ({
  version,
  tarballUrl: `https://example.test/${version}.tgz`,
  sha256,
});

const rawEntry = (overrides: Record<string, unknown> = {}) => ({
  slug: 'acme.paperless-integration',
  displayName: 'Paperless-ngx Media Integration',
  description: 'Reference Paperless documents as game rulebooks.',
  author: { name: 'An Author', githubHandle: 'an-author', securityContact: 'security@example.test' },
  category: 'media-integration',
  official: false,
  deprecated: false,
  releases: { stable: rawRelease('1.2.0'), beta: rawRelease('1.3.0-beta.2', SHA_B) },
  ...overrides,
});

const rawIndex = (plugins: unknown[] = [rawEntry()], overrides: Record<string, unknown> = {}) => ({
  registrySchemaVersion: 1,
  slug: 'bge-official',
  name: 'Board Games Empire official registry',
  plugins,
  ...overrides,
});

const parsed = (body: unknown) => {
  const result = parseRegistryIndex(body);

  if (result.kind !== 'parsed') {
    throw new Error(`expected a parsed index, got ${result.kind}`);
  }

  return result;
};

const release = (version: string): RegistryRelease => ({
  version,
  tarballUrl: `https://example.test/${version}.tgz`,
  sha256: SHA_A,
});

const entryWith = (releases: RegistryEntry['releases']): RegistryEntry => ({
  slug: 'acme.paperless-integration',
  displayName: 'Paperless',
  description: 'Paperless',
  author: { name: 'An Author' },
  category: 'media-integration',
  official: false,
  deprecated: false,
  releases,
});

const enabled = (...channels: PluginReleaseChannelValue[]): ReadonlySet<PluginReleaseChannelValue> => new Set(channels);

describe('parseRegistryIndex (#1097)', () => {
  it('parses a valid index and drops fields it does not know (#1097)', () => {
    const result = parsed(
      rawIndex([rawEntry({ futureField: 'x', author: { name: 'An Author', futureNested: 1 } })], {
        futureHeaderField: 'y',
        maintainer: { name: 'Maintainer' },
        channels: ['dev', 'beta', 'stable'],
        pluginCount: 1,
        generatedAt: '2026-12-17T00:00:00Z',
      }),
    );

    expect(result.skipped).toEqual([]);
    expect(result.index).not.toHaveProperty('futureHeaderField');
    expect(result.index).not.toHaveProperty('maintainer');
    expect(result.index).toMatchObject({
      registrySchemaVersion: 1,
      slug: 'bge-official',
      generatedAt: '2026-12-17T00:00:00Z',
    });
    expect(result.index.entries).toHaveLength(1);
    expect(result.index.entries[0]).not.toHaveProperty('futureField');
    expect(result.index.entries[0]?.author).toEqual({ name: 'An Author' });
    expect(result.index.entries[0]?.releases.stable).toEqual(release('1.2.0'));
  });

  it('lowercases a checksum the registry wrote in capitals', () => {
    const result = parsed(rawIndex([rawEntry({ releases: { stable: rawRelease('1.2.0', 'AB'.repeat(32)) } })]));

    expect(result.index.entries[0]?.releases.stable?.sha256).toBe('ab'.repeat(32));
  });

  it('reports an unknown registrySchemaVersion as unsupported and reads no entry', () => {
    const result = parseRegistryIndex({ registrySchemaVersion: 2, plugins: [rawEntry()] });

    expect(result).toEqual({ kind: 'unsupported', registrySchemaVersion: 2 });
  });

  it.each([null, [], '<html>', 42, undefined])('reports a body that is not an object as malformed (%j)', (body) => {
    expect(parseRegistryIndex(body)).toEqual({ kind: 'malformed', issues: ['index is not an object'] });
  });

  it.each([{}, { plugins: [] }, { error: 'bad gateway' }])(
    'reports an object with no registrySchemaVersion as malformed, not unsupported (%j)',
    (body) => {
      expect(parseRegistryIndex(body)).toEqual({ kind: 'malformed', issues: ['registrySchemaVersion: missing'] });
    },
  );

  it.each(['1', null, true, [1]])(
    'reports a registrySchemaVersion that is not a number as malformed (%j)',
    (version) => {
      expect(parseRegistryIndex({ registrySchemaVersion: version, plugins: [] })).toEqual({
        kind: 'malformed',
        issues: ['registrySchemaVersion: not a number'],
      });
    },
  );

  it('keeps unsupported for a number this server cannot read', () => {
    expect(parseRegistryIndex({ registrySchemaVersion: 0, plugins: [] })).toEqual({
      kind: 'unsupported',
      registrySchemaVersion: 0,
    });
  });

  it('reports a header that fails its schema, or plugins that is not an array, as malformed', () => {
    expect(parseRegistryIndex(rawIndex([], { slug: 'No' })).kind).toBe('malformed');
    expect(parseRegistryIndex(rawIndex([], { plugins: { not: 'an array' } })).kind).toBe('malformed');
    expect(parseRegistryIndex({ registrySchemaVersion: 1, slug: 'bge-official', name: 'x' }).kind).toBe('malformed');
  });

  it('refuses a registry slug with an author part: only plugin slugs have one (#1102)', () => {
    expect(parseRegistryIndex(rawIndex([], { slug: 'alice.registry' })).kind).toBe('malformed');
    expect(parseRegistryIndex(rawIndex([], { slug: 'bge-official' })).kind).toBe('parsed');
  });

  it('skips a malformed entry and keeps the valid ones, carrying official', () => {
    const withoutCategory = rawEntry({ slug: 'acme.bad-one', category: undefined });
    const result = parsed(rawIndex([rawEntry({ slug: 'acme.good-one', official: true }), withoutCategory]));

    expect(result.index.entries.map((entry) => entry.slug)).toEqual(['acme.good-one']);
    expect(result.index.entries[0]?.official).toBe(true);
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: 'entry', position: 1, slug: 'acme.bad-one', issues: [expect.any(String)] }),
    ]);
  });

  it('skips an entry that is not an object, with no slug to name it', () => {
    const result = parsed(rawIndex([null, 'text', rawEntry()]));

    expect(result.index.entries).toHaveLength(1);
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: 'entry', position: 0, slug: null }),
      expect.objectContaining({ kind: 'entry', position: 1, slug: null }),
    ]);
  });

  it('skips a release with a non-canonical version and keeps its entry (#318)', () => {
    const result = parsed(
      rawIndex([rawEntry({ releases: { stable: rawRelease('v1.2.0'), beta: rawRelease('1.3.0-beta.2', SHA_B) } })]),
    );

    expect(result.skipped).toEqual([
      { kind: 'release', slug: 'acme.paperless-integration', channel: 'stable', reason: 'version-not-canonical' },
    ]);
    expect(result.index.entries).toHaveLength(1);
    expect(Object.keys(result.index.entries[0]?.releases ?? {})).toEqual(['beta']);
  });

  it('skips a release on a channel the server does not know', () => {
    const result = parsed(
      rawIndex([rawEntry({ releases: { stable: rawRelease('1.2.0'), operator: rawRelease('9.9.9') } })]),
    );

    expect(result.skipped).toEqual([
      { kind: 'release', slug: 'acme.paperless-integration', channel: 'operator', reason: 'unknown-channel' },
    ]);
    expect(Object.keys(result.index.entries[0]?.releases ?? {})).toEqual(['stable']);
  });

  it('skips a release that is malformed and keeps its entry', () => {
    const result = parsed(
      rawIndex([
        rawEntry({
          releases: {
            stable: { ...rawRelease('1.2.0'), sha256: 'not-a-checksum' },
            beta: { ...rawRelease('1.3.0-beta.2'), tarballUrl: 'ftp://example.test/x.tgz' },
            dev: 'nonsense',
          },
        }),
      ]),
    );

    expect(result.skipped.map((skip) => skip.kind === 'release' && [skip.channel, skip.reason])).toEqual([
      ['stable', 'malformed'],
      ['beta', 'malformed'],
      ['dev', 'malformed'],
    ]);
    expect(result.index.entries[0]?.releases).toEqual({});
  });

  it('skips an entry whose releases is not an object', () => {
    const result = parsed(rawIndex([rawEntry({ releases: ['1.2.0'] })]));

    expect(result.index.entries).toEqual([]);
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'entry', slug: 'acme.paperless-integration' })]);
  });

  it('skips a later entry with the same slug', () => {
    const result = parsed(
      rawIndex([
        rawEntry({ displayName: 'First' }),
        rawEntry({ displayName: 'Second' }),
        rawEntry({ slug: 'someone-else.paperless-integration' }),
      ]),
    );

    expect(result.index.entries.map((entry) => entry.displayName)).toEqual([
      'First',
      'Paperless-ngx Media Integration',
    ]);
    expect(result.skipped).toEqual([{ kind: 'duplicate', position: 1, slug: 'acme.paperless-integration' }]);
  });

  it('does not let a malformed entry hold the slug against a valid one that follows it', () => {
    const result = parsed(rawIndex([rawEntry({ category: 'nonsense' }), rawEntry()]));

    expect(result.index.entries).toHaveLength(1);
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'entry', position: 0 })]);
  });

  it('treats localized text with no well-formed language tag as malformed', () => {
    const result = parsed(
      rawIndex([
        rawEntry({ displayName: { 'not a tag!': 'x' } }),
        rawEntry({ slug: 'acme.second-one', displayName: { en: 'Fine', 'not a tag!': 'x' } }),
        rawEntry({ slug: 'acme.third-one', displayName: { en: 'Fine', de: 'Gut' }, description: { en: 'Fine' } }),
      ]),
    );

    expect(result.index.entries.map((entry) => entry.slug)).toEqual(['acme.second-one', 'acme.third-one']);
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'entry', position: 0 })]);
  });

  it('accepts an index with no plugins (#1097)', () => {
    const result = parsed(rawIndex([]));

    expect(result.index.entries).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('keeps an entry that has no releases at all', () => {
    const result = parsed(rawIndex([rawEntry({ releases: undefined })]));

    expect(result.index.entries[0]?.releases).toEqual({});
  });

  it('treats an entry with no official or deprecated flag as neither', () => {
    const result = parsed(rawIndex([rawEntry({ official: undefined, deprecated: undefined })]));

    expect(result.index.entries[0]).toMatchObject({ official: false, deprecated: false });
  });
});

describe('offeredRelease (#1097)', () => {
  const entry = entryWith({ stable: release('1.2.0'), beta: release('1.3.0-beta.2') });

  it('picks the newest release on an enabled channel', () => {
    expect(offeredRelease(entry, enabled('stable'))).toEqual({ channel: 'stable', release: release('1.2.0') });
    expect(offeredRelease(entry, enabled('stable', 'beta'))).toEqual({
      channel: 'beta',
      release: release('1.3.0-beta.2'),
    });
  });

  it('prefers stable when two channels carry the same version', () => {
    const same = entryWith({ stable: release('1.2.0'), beta: release('1.2.0'), dev: release('1.2.0') });

    expect(offeredRelease(same, enabled('dev', 'beta', 'stable'))?.channel).toBe('stable');
    expect(offeredRelease(same, enabled('dev', 'beta'))?.channel).toBe('beta');
  });

  it('offers a prerelease version on stable like any other (#84)', () => {
    const prerelease = entryWith({ stable: release('2.0.0-rc.1') });

    expect(offeredRelease(prerelease, enabled('stable'))).toEqual({
      channel: 'stable',
      release: release('2.0.0-rc.1'),
    });
  });

  it('ranks versions by semver, so 1.10.0 beats 1.9.0 (#318)', () => {
    const tens = entryWith({ stable: release('1.9.0'), dev: release('1.10.0') });

    expect(offeredRelease(tens, enabled('stable', 'dev'))?.release.version).toBe('1.10.0');
  });

  it('is null when no release is on an enabled channel, and entryChannels lists what it has', () => {
    const betaOnly = entryWith({ beta: release('1.3.0-beta.2') });

    expect(offeredRelease(betaOnly, enabled('stable'))).toBeNull();
    expect(offeredRelease(betaOnly, enabled())).toBeNull();
    expect(entryChannels(betaOnly)).toEqual(['beta']);
  });

  it("lists an entry's channels in channel order, whatever order the index wrote them", () => {
    const all = entryWith({ dev: release('1.0.0'), stable: release('1.0.0'), beta: release('1.0.0') });

    expect(entryChannels(all)).toEqual(['stable', 'beta', 'dev']);
    expect(entryChannels(entryWith({}))).toEqual([]);
  });
});

describe('listedReleases (#1101)', () => {
  const entry = entryWith({ beta: release('1.5.0'), stable: release('1.4.0') });

  it('lists a release for every channel the entry has one on, stable first, each marked enabled or not', () => {
    expect(listedReleases(entry, enabled('stable', 'beta'))).toEqual([
      { channel: 'stable', enabled: true, release: release('1.4.0') },
      { channel: 'beta', enabled: true, release: release('1.5.0') },
    ]);
    expect(listedReleases(entry, enabled('stable'))).toEqual([
      { channel: 'stable', enabled: true, release: release('1.4.0') },
      { channel: 'beta', enabled: false, release: release('1.5.0') },
    ]);
  });

  it('keeps every release when no channel is enabled, and lists none for an entry with none', () => {
    expect(listedReleases(entry, enabled()).map((listed) => listed.enabled)).toEqual([false, false]);
    expect(listedReleases(entryWith({}), enabled('stable'))).toEqual([]);
  });
});
