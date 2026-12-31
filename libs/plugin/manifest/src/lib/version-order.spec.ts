import {
  compareVersions,
  isCanonicalVersion,
  isNewerVersion,
  newestVersion,
  satisfiesBgeCompat,
} from './version-order.js';

describe('version order (#318)', () => {
  it('ranks 1.10.0 above 1.9.0, which a string comparison gets backwards (#318)', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(isNewerVersion('1.10.0', '1.9.0')).toBe(true);
    expect(isNewerVersion('1.9.0', '1.10.0')).toBe(false);
  });

  it('orders prereleases below their release and by numeric identifier, never filtering them (#318)', () => {
    const versions = ['1.9.0', '1.10.0-beta.2', '1.10.0', '1.10.0-alpha', '1.10.0-beta.10'];

    expect([...versions].sort((a, b) => compareVersions(b, a))).toEqual([
      '1.10.0',
      '1.10.0-beta.10',
      '1.10.0-beta.2',
      '1.10.0-alpha',
      '1.9.0',
    ]);
    expect(isNewerVersion('1.10.0-beta.2', '1.9.0')).toBe(true);
  });

  it('reads an equal version as neither newer nor older (#318)', () => {
    expect(compareVersions('1.2.0', '1.2.0')).toBe(0);
    expect(isNewerVersion('1.2.0', '1.2.0')).toBe(false);
  });

  it('ignores build metadata, which is why a manifest version may not carry it (#318)', () => {
    expect(compareVersions('1.2.0+build.7', '1.2.0+build.8')).toBe(0);
    expect(isNewerVersion('1.2.0+build.8', '1.2.0+build.7')).toBe(false);
    expect(isNewerVersion('1.2.0+build.7', '1.2.0+build.8')).toBe(false);
  });

  it('throws on a version semver cannot read, since callers validate first (#318)', () => {
    expect(() => compareVersions('one.two', '1.0.0')).toThrow(TypeError);
    expect(() => isNewerVersion('1.0.0', 'one.two')).toThrow(TypeError);
  });

  describe('newestVersion', () => {
    it('picks the item with the highest version (#318)', () => {
      const releases = [{ version: '1.9.0' }, { version: '1.10.0' }, { version: '1.10.0-beta.10' }];

      expect(newestVersion(releases, (release) => release.version)).toBe(releases[1]);
    });

    it('keeps the first of equal versions (#318)', () => {
      const releases = [
        { id: 'a', version: '2.0.0' },
        { id: 'b', version: '2.0.0' },
      ];

      expect(newestVersion(releases, (release) => release.version)?.id).toBe('a');
    });

    it('gives undefined for an empty list (#318)', () => {
      expect(newestVersion([], (version: string) => version)).toBeUndefined();
    });
  });

  describe('isCanonicalVersion', () => {
    it.each(['1.2.0', '1.3.0-beta.2', '1.3.0-Beta.1', '0.0.1'])('accepts %p (#318)', (version) => {
      expect(isCanonicalVersion(version)).toBe(true);
    });

    it.each(['v1.2.0', '1.2.0+build.7', ' 1.2.0 ', 'one.two', '=1.2.0'])('refuses %p (#318)', (version) => {
      expect(isCanonicalVersion(version)).toBe(false);
    });
  });
});

describe('satisfiesBgeCompat (#1099)', () => {
  it('counts a prerelease of this server, which a plain semver range would leave out (#1099)', () => {
    expect(satisfiesBgeCompat('0.2.0-beta.1', '>=0.1.0')).toBe(true);
  });

  // The builds that follow a release are prereleases of its next patch, so they
  // run what the next patch would (#2076).
  it.each(['^0.5.0', '~0.5.0', '>=0.5.0', '0.5.x'])(
    'accepts an edge or dev build after 0.5.0 for %s, which takes later patches (#2076)',
    (range) => {
      expect(satisfiesBgeCompat('0.5.1-edge.25', range)).toBe(true);
      expect(satisfiesBgeCompat('0.5.1-dev', range)).toBe(true);
    },
  );

  it.each(['0.5.0', '<=0.5.0', '0.4.0 - 0.5.0', '^0.6.0'])(
    'refuses one for %s, which 0.5.1 is outside too (#2076)',
    (range) => {
      expect(satisfiesBgeCompat('0.5.1-edge.25', range)).toBe(false);
      expect(satisfiesBgeCompat('0.5.1', range)).toBe(false);
    },
  );

  it('refuses a version outside the range (#1099)', () => {
    expect(satisfiesBgeCompat('0.2.0', '>=1.0.0')).toBe(false);
  });
});
