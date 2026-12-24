import { NPM_PACKAGE_NAME_MAX_LENGTH, readLockedPackages } from './locked-packages.js';

const installed: Record<string, unknown> = {
  '': { name: 'the-plugin', version: '1.0.0' },
  'node_modules/lodash': { version: '4.17.15' },
  'node_modules/a/node_modules/lodash': { version: '4.17.21' },
  'node_modules/my-http': { name: 'axios', version: '1.7.0' },
  'node_modules/@s/b': { version: '2.0.0', optional: true },
  'node_modules/both': { version: '1.0.0', devOptional: true },
  'node_modules/jest': { version: '29.0.0', dev: true },
  'node_modules/linked': { resolved: 'packages/linked', link: true },
  'packages/linked': { version: '1.0.0' },
};

const lockfile = (packages: Record<string, unknown>, lockfileVersion = 3): string =>
  JSON.stringify({ name: 'the-plugin', lockfileVersion, packages });

const read = (text: string): Record<string, readonly string[]> => {
  const result = readLockedPackages(text);
  if (result.kind !== 'read') {
    throw new Error(`expected a readable lockfile, got: ${result.detail}`);
  }

  return Object.fromEntries(result.packages);
};

const expected = {
  lodash: ['4.17.15', '4.17.21'],
  axios: ['1.7.0'],
  '@s/b': ['2.0.0'],
  both: ['1.0.0'],
};

describe('readLockedPackages (#1095)', () => {
  it('reads what --omit=dev installs, under the name each package was published as (#1095)', () => {
    expect(read(lockfile(installed))).toEqual(expected);
  });

  it('reads a lockfile that starts with a byte order mark, as npm does (#1855)', () => {
    expect(read(`\uFEFF${lockfile(installed)}`)).toEqual(expected);
  });

  it('reads a version 2 lockfile the same way, ignoring its old dependencies field (#1095)', () => {
    const text = JSON.stringify({
      lockfileVersion: 2,
      packages: installed,
      dependencies: { ghost: { version: '1.0.0' } },
    });

    expect(read(text)).toEqual(expected);
  });

  it('reads an installed package wherever it came from (#1095)', () => {
    const packages = {
      'node_modules/fork': { version: '1.0.0', resolved: 'git+ssh://git@github.com/someone/fork.git#0a1b2c3' },
      'node_modules/packed': { version: '1.0.0', resolved: 'file:vendor/packed-1.0.0.tgz' },
      'node_modules/@acme/sdk': { version: '1.0.0', resolved: 'https://npm.acme.example/@acme/sdk/-/sdk-1.0.0.tgz' },
      'node_modules/unsaid': { version: '1.0.0' },
    };

    expect(read(lockfile(packages))).toEqual({
      fork: ['1.0.0'],
      packed: ['1.0.0'],
      '@acme/sdk': ['1.0.0'],
      unsaid: ['1.0.0'],
    });
  });

  it('lists a version installed twice once (#1095)', () => {
    const packages = {
      'node_modules/lodash': { version: '4.17.15' },
      'node_modules/a/node_modules/lodash': { version: '4.17.15' },
    };

    expect(read(lockfile(packages))).toEqual({ lodash: ['4.17.15'] });
  });

  it('gives an empty map for a lockfile with only development dependencies (#1095)', () => {
    expect(read(lockfile({ '': {}, 'node_modules/jest': { version: '29.0.0', dev: true } }))).toEqual({});
  });

  it.each(['Upper', '@s/b', 'constructor', 'a'.repeat(NPM_PACKAGE_NAME_MAX_LENGTH)])(
    'accepts the name %j (#1095)',
    (name) => {
      expect(read(lockfile({ [`node_modules/${name}`]: { version: '1.0.0' } }))).toEqual({ [name]: ['1.0.0'] });
    },
  );

  const unpublishable = [
    'a\nb',
    'a\u001b[31m',
    'a b',
    '_x',
    '.x',
    '-x',
    '__proto__',
    'a/b',
    '@s/b c',
    '\ud800',
    'a'.repeat(NPM_PACKAGE_NAME_MAX_LENGTH + 1),
  ];

  const unreadable = (text: string): void => {
    expect(readLockedPackages(text)).toEqual({ kind: 'unreadable', detail: expect.any(String) });
  };

  it.each(unpublishable)('is unreadable with a key naming %j, which npm could never publish (#1095)', (name) => {
    unreadable(lockfile({ [`node_modules/${name}`]: { version: '1.0.0' } }));
  });

  it.each(unpublishable)('is unreadable with a name field of %j (#1095)', (name) => {
    unreadable(lockfile({ 'node_modules/alias': { name, version: '1.0.0' } }));
  });

  it('is unreadable with __proto__ written as JSON text (#1095)', () => {
    unreadable('{"lockfileVersion":3,"packages":{"node_modules/__proto__":{"version":"1.0.0"}}}');
    unreadable('{"lockfileVersion":3,"packages":{"node_modules/a":{"name":"__proto__","version":"1.0.0"}}}');
  });

  it('never puts a package name into the detail, which is logged (#1095)', () => {
    const result = readLockedPackages(lockfile({ 'node_modules/_secret': { version: '1.0.0' } }));

    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it.each([
    ['a version 1 lockfile', JSON.stringify({ lockfileVersion: 1, dependencies: {} })],
    ['a version 1 lockfile with a packages map', lockfile(installed, 1)],
    ['text that is not JSON', 'lockfile: nope'],
    ['no packages map', JSON.stringify({ lockfileVersion: 3 })],
    ['a JSON array', '[]'],
    ['a version that is not semver', lockfile({ 'node_modules/a': { version: 'latest' } })],
    ['an installed entry with no version and no link', lockfile({ 'node_modules/a': {} })],
    ['a dev flag that is not a boolean', lockfile({ 'node_modules/a': { version: '1.0.0', dev: 'yes' } })],
  ])('is unreadable: %s (#1095)', (_label, text) => {
    unreadable(text);
  });
});
