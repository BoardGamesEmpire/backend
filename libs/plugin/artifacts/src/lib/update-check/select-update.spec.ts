import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import type { UpdateCandidate } from './select-update';
import { selectUpdate } from './select-update';

const candidate = (
  version: string,
  {
    channel = 'stable',
    registrySlug = 'community',
    bgeCompat,
  }: { bgeCompat?: string; channel?: PluginReleaseChannelValue; registrySlug?: string | null } = {},
): UpdateCandidate => ({
  channel,
  registrySlug,
  release: { version, tarballUrl: `https://example.test/${version}.tgz`, sha256: 'a'.repeat(64), bgeCompat },
});

const select = (candidates: readonly UpdateCandidate[], accepted: PluginReleaseChannelValue[] = ['stable']) =>
  selectUpdate({ candidates, accepted: new Set(accepted), current: '1.2.0', bgeVersion: '2.0.0' });

describe('selectUpdate (#1099)', () => {
  it('finds nothing among no releases', () => {
    expect(select([])).toEqual({ found: null, incompatible: [] });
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

    expect(select([excluded, included])).toEqual({ found: included, incompatible: [excluded] });
  });

  // Only a release that would otherwise be offered is worth a warning.
  it('names as incompatible only releases that are newer and on an accepted channel', () => {
    const result = select([
      candidate('1.1.0', { bgeCompat: '>=3.0.0' }),
      candidate('1.4.0', { channel: 'dev', bgeCompat: '>=3.0.0' }),
    ]);

    expect(result).toEqual({ found: null, incompatible: [] });
  });
});
