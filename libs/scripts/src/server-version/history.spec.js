'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { versionAtHead } = require('./history');

/**
 * Without git's own variables: run inside a git hook, GIT_DIR or
 * GIT_INDEX_FILE would point these commands at the real repository instead of
 * the temp one, as in `spec-swcrc/check.spec.js`.
 */
const ENV_WITHOUT_GIT = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

/**
 * Runs git in a temp repository. The global config may sign commits and tags, and a
 * signing prompt would hang the test, so signing is switched off here.
 */
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    env: ENV_WITHOUT_GIT,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }

  return result.stdout.trim();
}

describe('versionAtHead (#2076)', () => {
  let tmp;
  let repo;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bge-server-version-'));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'master');
    git(repo, 'config', 'user.name', 'Spec');
    git(repo, 'config', 'user.email', 'spec@example.invalid');
    // What GitHub's server allows, and a file:// clone needs for `--filter`.
    git(repo, 'config', 'uploadpack.allowFilter', 'true');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function commit(message, files = {}) {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(repo, name), content);
    }

    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--allow-empty', '-m', message);
  }

  const manifest = (version, dependency = '1.0.0', indent = 2) => ({
    'package.json': `${JSON.stringify({ name: 'spec', version, dependencies: { nx: dependency } }, null, indent)}\n`,
  });

  /** Merges a branch of three commits, as a pull request's merge button does. */
  function mergeThreeCommits(name) {
    git(repo, 'checkout', '-q', '-b', name);
    commit(`${name} 1`, { [`${name}-1`]: '' });
    commit(`${name} 2`, { [`${name}-2`]: '' });
    commit(`${name} 3`, { [`${name}-3`]: '' });
    git(repo, 'checkout', '-q', 'master');
    git(repo, 'merge', '-q', '--no-ff', '-m', `Merge ${name}`, name);
  }

  function clone(...options) {
    const dir = path.join(tmp, 'clone');
    git(tmp, 'clone', '-q', ...options, pathToFileURL(repo).href, dir);

    return dir;
  }

  it('is the release itself at the commit that set the version', () => {
    commit('first', manifest('0.4.0'));
    commit('chore(release): 0.5.0', manifest('0.5.0'));

    expect(versionAtHead({ cwd: repo })).toBe('0.5.0');
  });

  it('is the release at a merge that brought the version in, as v0.1.0 did', () => {
    commit('first', manifest('0.0.0'));
    git(repo, 'checkout', '-q', '-b', 'releases');
    commit('set the version', manifest('0.1.0'));
    commit('and more', { notes: '' });
    git(repo, 'checkout', '-q', 'master');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge releases', 'releases');

    expect(versionAtHead({ cwd: repo })).toBe('0.1.0');
  });

  it('is the release at a first commit, which has nothing before it to differ from', () => {
    commit('first', manifest('0.1.0'));

    expect(versionAtHead({ cwd: repo })).toBe('0.1.0');
  });

  it('counts a merge once however many commits it brings, and a squash once', () => {
    commit('first', manifest('0.5.0'));

    mergeThreeCommits('feature');
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.1');

    commit('squashed (#2)', { squashed: '' });
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.2');
  });

  it('starts again at the next release', () => {
    commit('first', manifest('0.5.0'));
    commit('fix', { fix: '' });
    commit('chore(release): 0.5.1', manifest('0.5.1'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1');

    commit('feat', { feat: '' });
    expect(versionAtHead({ cwd: repo })).toBe('0.5.2-edge.1');
  });

  // A revert of the release commit (#2076): the later code would call itself the
  // older release, and the merges after it would reuse that release's numbers.
  it.each([
    ['0.5.1', '0.5.0'],
    ['0.5.10', '0.5.9'],
    ['0.10.0', '0.9.3'],
    ['1.0.0', '0.12.4'],
  ])('refuses a commit that lowers the version, and those after it: %s back to %s', (released, lowered) => {
    commit('first', manifest(lowered));
    commit(`chore(release): ${released}`, manifest(released));
    commit('Revert the release', manifest(lowered));
    expect(() => versionAtHead({ cwd: repo })).toThrow(`to ${lowered}, below the last release's, ${released}`);

    commit('later', { later: '' });
    expect(() => versionAtHead({ cwd: repo })).toThrow(`to ${lowered}, below the last release's, ${released}`);
  });

  it('counts on from the release once a lowered version is restored, so that no number is used twice', () => {
    commit('first', manifest('0.5.0'));
    commit('chore(release): 0.5.1', manifest('0.5.1'));
    git(repo, 'tag', '-a', '-m', 'v0.5.1', 'v0.5.1');
    commit('fix', { fix: '' });
    expect(versionAtHead({ cwd: repo })).toBe('0.5.2-edge.1');

    commit('Revert the release', manifest('0.5.0'));
    commit('restore the version', manifest('0.5.1'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.2-edge.3');

    commit('chore(release): 0.5.2', manifest('0.5.2'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.2');
  });

  it('counts a restored version from the commit that first set it, when its tag sits on a later one', () => {
    commit('first', manifest('0.4.0'));
    commit('chore(release): 0.5.0', manifest('0.5.0'));
    commit('later', { later: '' });
    git(repo, 'tag', 'v0.5.0');
    commit('fix', { fix: '' });
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.2');

    commit('Revert the release', manifest('0.4.0'));
    commit('restore the version', manifest('0.5.0'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.4');
  });

  // Each step up looks like a release on its own, so only the tag shows that a
  // later version was released (#2076).
  it('refuses a version raised again, but not all the way to the last release', () => {
    for (const version of ['0.5.0', '0.5.1', '0.5.2', '0.5.10']) {
      commit(`chore(release): ${version}`, manifest(version));
      git(repo, 'tag', '-a', '-m', `v${version}`, `v${version}`);
    }

    commit('Revert the releases', manifest('0.5.0'));
    expect(() => versionAtHead({ cwd: repo })).toThrow('Restore 0.5.10');

    commit('restore too little', manifest('0.5.2'));
    expect(() => versionAtHead({ cwd: repo })).toThrow('Restore 0.5.10');

    commit('later', { later: '' });
    expect(() => versionAtHead({ cwd: repo })).toThrow('Restore 0.5.10');

    commit('restore the version', manifest('0.5.10'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.11-edge.4');
  });

  it("doesn't take a tag for the last release when it is a release candidate's, or on another branch", () => {
    commit('first', manifest('0.5.0'));
    git(repo, 'tag', 'v1.0.0-rc.1');
    git(repo, 'checkout', '-q', '-b', 'other');
    commit('elsewhere', manifest('2.0.0'));
    git(repo, 'tag', 'v2.0.0');
    git(repo, 'checkout', '-q', 'master');
    commit('later', { later: '' });

    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.1');
  });

  it('goes by the commit that set the version when the tag sits on a later one', () => {
    commit('first', manifest('0.5.0'));
    commit('later', { later: '' });
    git(repo, 'tag', 'v0.5.0');

    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.1');
  });

  it("doesn't take another change to package.json for a release: a dependency, or its layout", () => {
    commit('first', manifest('0.5.0'));
    commit('bump nx', manifest('0.5.0', '2.0.0'));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.1');

    commit('indent by four', manifest('0.5.0', '2.0.0', 4));
    expect(versionAtHead({ cwd: repo })).toBe('0.5.1-edge.2');
  });

  it('counts the commits from before package.json existed as nothing', () => {
    commit('before', { readme: '' });
    commit('add package.json', manifest('0.1.0'));
    expect(versionAtHead({ cwd: repo })).toBe('0.1.0');

    commit('after', { after: '' });
    expect(versionAtHead({ cwd: repo })).toBe('0.1.1-edge.1');
  });

  it("reads HEAD's own package.json, not one edited in the working tree", () => {
    commit('first', manifest('0.5.0'));
    fs.writeFileSync(path.join(repo, 'package.json'), manifest('9.9.9')['package.json']);

    expect(versionAtHead({ cwd: repo })).toBe('0.5.0');
  });

  it("works in a clone without file contents, as CI's checkout is", () => {
    commit('first', manifest('0.4.0'));
    commit('chore(release): 0.5.0', manifest('0.5.0'));
    commit('bump nx', manifest('0.5.0', '2.0.0'));
    commit('later', { later: '' });

    expect(versionAtHead({ cwd: clone('--filter=blob:none') })).toBe('0.5.1-edge.2');
  });

  it("fails when a file's content can't be fetched, rather than read it as missing and call the commit a release", () => {
    commit('first', manifest('0.5.0'));
    commit('bump nx', manifest('0.5.0', '2.0.0'));
    const partial = clone('--filter=blob:none');
    fs.renameSync(repo, `${repo}-gone`);

    expect(() => versionAtHead({ cwd: partial })).toThrow(/package\.json/);
  });

  // At the edge of a shallow clone, every commit looks like the first one, so
  // an edge build would call itself a release. One deep enough to hold the
  // release is refused too: whether it is can't be told from inside it.
  it.each([1, 2, 3])('refuses a shallow clone, %d commits deep', (depth) => {
    commit('before', manifest('0.4.0'));
    commit('chore(release): 0.5.0', manifest('0.5.0'));
    commit('later', { later: '' });

    expect(() => versionAtHead({ cwd: clone('--depth', String(depth)) })).toThrow(/shallow/);
  });

  it.each(['1.0.0-rc.1', 'v1.0.0', '1.0'])('refuses a package.json version that is not plain X.Y.Z: %s', (version) => {
    commit('first', manifest(version));

    expect(() => versionAtHead({ cwd: repo })).toThrow(version);
  });

  it('fails where there is no package.json to read', () => {
    commit('first', { readme: '' });

    expect(() => versionAtHead({ cwd: repo })).toThrow(/package\.json/);
  });
});
