import { PluginReleaseChannel } from '@bge/database';
import type { KnownAdvisory } from '@bge/plugin';
import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import type { UpdateCandidate } from './select-update';
import { selectUpdate } from './select-update';

const candidate = (
  version: string,
  {
    channel = 'stable',
    registrySlug = 'community',
    bgeCompat,
    securityAdvisory,
  }: {
    bgeCompat?: string;
    channel?: PluginReleaseChannelValue;
    registrySlug?: string | null;
    securityAdvisory?: string;
  } = {},
): UpdateCandidate => ({
  channel,
  registrySlug,
  release: {
    version,
    tarballUrl: `https://example.test/${version}.tgz`,
    sha256: 'a'.repeat(64),
    bgeCompat,
    securityAdvisory,
  },
});

const select = (
  candidates: readonly UpdateCandidate[],
  accepted: PluginReleaseChannelValue[] = ['stable'],
  keptAdvisories: KnownAdvisory[] = [],
) => selectUpdate({ candidates, keptAdvisories, accepted: new Set(accepted), current: '1.2.0', bgeVersion: '2.0.0' });

describe('selectUpdate (#1099)', () => {
  it('finds nothing among no releases', () => {
    expect(select([])).toEqual({ found: null, advisories: [], incompatible: [] });
  });

  it.each(['1.2.0', '1.1.9', '1.2.0-rc.1'])('drops %s, which is not newer than the plugin', (version) => {
    expect(select([candidate(version)]).found).toBeNull();
  });

  // As a string '1.10.0' sorts before '1.9.0' (#318).
  it('takes the newest as semver orders them', () => {
    expect(select([candidate('1.9.0'), candidate('1.10.0')]).found?.release.version).toBe('1.10.0');
  });

  it('takes a release on a channel only when the plugin accepts it', () => {
    const releases = [candidate('1.3.0'), candidate('1.4.0', { channel: 'beta' })];

    expect(select(releases).found?.release.version).toBe('1.3.0');
    expect(select(releases, ['stable', 'beta']).found?.release.version).toBe('1.4.0');
  });

  // The registry's release comes first in the list, so it wins a tie.
  it('takes the first of equal versions', () => {
    const fromRegistry = candidate('1.3.0');
    const fromAuthor = candidate('1.3.0', { registrySlug: null });

    expect(select([fromRegistry, fromAuthor]).found).toBe(fromRegistry);
  });

  it('skips a release whose bgeCompat excludes this server, and takes the next one', () => {
    const excluded = candidate('1.4.0', { bgeCompat: '>=3.0.0' });
    const included = candidate('1.3.0', { bgeCompat: '^2.0.0' });

    expect(select([excluded, included])).toEqual({ found: included, advisories: [], incompatible: [excluded] });
  });

  // Only a release that would otherwise be offered is worth a warning.
  it('names as incompatible only releases that are newer and on an accepted channel', () => {
    const result = select([
      candidate('1.1.0', { bgeCompat: '>=3.0.0' }),
      candidate('1.4.0', { channel: 'dev', bgeCompat: '>=3.0.0' }),
    ]);

    expect(result).toEqual({ found: null, advisories: [], incompatible: [] });
  });

  // A security fix must not go unheard because another release is offered.
  describe('the advisories', () => {
    const LEAK = 'Fixes a token leak.';
    const known = (overrides: Partial<KnownAdvisory> = {}): KnownAdvisory => ({
      version: '1.2.1',
      channel: PluginReleaseChannel.Stable,
      registrySlug: 'community',
      bgeCompat: null,
      securityAdvisory: LEAK,
      ...overrides,
    });

    it('names an advised release that a newer one without an advisory is offered over', () => {
      const beta = candidate('1.3.0-beta.1', { channel: 'beta' });
      const { advisories, found } = select([candidate('1.2.1', { securityAdvisory: LEAK }), beta], ['stable', 'beta']);

      expect(found).toBe(beta);
      expect(advisories).toEqual([known()]);
    });

    it('names the author’s advisory on a version the registry wins the tie for', () => {
      const fromRegistry = candidate('1.3.0');
      const { advisories, found } = select([
        fromRegistry,
        candidate('1.3.0', { registrySlug: null, securityAdvisory: LEAK }),
      ]);

      expect(found).toBe(fromRegistry);
      expect(advisories).toEqual([known({ version: '1.3.0', registrySlug: null })]);
    });

    // Each copy stands or falls by its own source's settings when it is read.
    it('names them newest first, with the copy each source gives, the registry’s first', () => {
      const { advisories } = select([
        candidate('1.2.1', { securityAdvisory: LEAK }),
        candidate('1.10.0', { securityAdvisory: LEAK }),
        candidate('1.10.0', { registrySlug: null, securityAdvisory: LEAK }),
      ]);

      expect(advisories).toEqual([
        known({ version: '1.10.0' }),
        known({ version: '1.10.0', registrySlug: null }),
        known(),
      ]);
    });

    it('names one a kept release and a kept advisory both give once', () => {
      expect(select([candidate('1.2.1', { securityAdvisory: LEAK })], ['stable'], [known()]).advisories).toEqual([
        known(),
      ]);
    });

    it.each([
      ['older than the plugin', candidate('1.1.0', { securityAdvisory: LEAK })],
      ['on a channel it does not accept', candidate('1.3.0', { channel: 'dev', securityAdvisory: LEAK })],
      ['not for this server', candidate('1.3.0', { bgeCompat: '>=3.0.0', securityAdvisory: LEAK })],
    ])('names none that is %s', (_label, advised) => {
      expect(select([advised]).advisories).toEqual([]);
    });

    it('judges a kept advisory as it does a release', () => {
      const kept = [
        known(),
        known({ version: '1.1.0' }),
        known({ version: '1.4.0', channel: PluginReleaseChannel.Dev }),
        known({ version: '1.5.0', bgeCompat: '>=3.0.0' }),
      ];

      expect(select([], ['stable'], kept).advisories).toEqual([known()]);
    });
  });
});
