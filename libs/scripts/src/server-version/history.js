'use strict';
/**
 * Which server version does a commit build? (#2076)
 *
 * The commit that set the version in the root package.json is the release, and
 * reports `X.Y.Z`. Every later commit on master reports `X.Y.(Z+1)-edge.<n>`,
 * where `n` counts the merges since, so that a bug report names one build in a
 * form anyone can read out. docs/RELEASING.md has the way back, from `n` to the
 * commit.
 *
 * It goes by that commit and not by the release's tag. semantic-release pushes
 * the tag seconds after the commit, so the release's own CI run can check out
 * before the tag exists, and would then take the release for an edge build.
 *
 * It uses only git and Node's own modules, because build-push in ci.yml runs it
 * with nothing installed.
 */
const { spawnSync } = require('node:child_process');

const { isLower, nextPatch } = require('./next-patch');

/**
 * The environment without git's own variables. A git hook exports some of them,
 * and git would then read that index or repository instead of the one at `cwd`,
 * as `spec-swcrc/check.js` explains.
 */
const ENV_WITHOUT_GIT = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function git(cwd, args, what) {
  const result = spawnSync('git', args, { cwd, env: ENV_WITHOUT_GIT, encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(`git could not read ${what}: ${result.stderr.trim() || `exit ${result.status}`}`);
  }

  return result.stdout.trim();
}

/**
 * The version in a commit's root package.json, or null when the commit has
 * none. The tree says whether the file is there, and only then is its content
 * read. CI's clone leaves contents out and fetches each when it is read, and a
 * fetch that fails has to stop the build: taken for a missing file, it would
 * make the next commit look like a release.
 */
function versionAt(cwd, commit) {
  const entry = git(cwd, ['ls-tree', '--format=%(objectname)', commit, '--', 'package.json'], `${commit}'s tree`);
  if (entry === '') {
    return null;
  }

  return JSON.parse(git(cwd, ['cat-file', 'blob', entry], `${commit}'s package.json`)).version;
}

/** The version in the commit's first parent, or null when it has no parent. */
function versionBefore(cwd, commit) {
  const [parent] = git(cwd, ['log', '-1', '--format=%P', commit], `${commit}'s parents`).split(' ');

  return parent === '' ? null : versionAt(cwd, parent);
}

/**
 * The commit that set the version HEAD carries: the newest one, along the first
 * parents, whose package.json has another version than the commit before it.
 * The versions are compared, not the text, since most changes to package.json
 * are a dependency's. Following first parents counts a merged branch as the one
 * merge it was.
 */
function releaseCommit(cwd) {
  const changed = git(cwd, ['log', '--first-parent', '--format=%H', 'HEAD', '--', 'package.json'], 'the history');
  const release = changed.split('\n').find((commit) => {
    return commit !== '' && versionAt(cwd, commit) !== versionBefore(cwd, commit);
  });
  if (release === undefined) {
    throw new Error('no commit in the history sets a version in package.json');
  }

  return release;
}

/**
 * Where the count starts: the commit that set the version, or the release's tag
 * when that is older. It is older only after someone lowered the version and
 * then restored it. Counting from the restoring commit would call it the release
 * a second time, and give the merges after it numbers already used.
 */
function countedFrom(cwd, release, version) {
  const tag = `refs/tags/v${version}`;

  return (
    git(cwd, ['for-each-ref', '--format=%(refname)', `--merged=${release}`, tag], `the tag v${version}`) || release
  );
}

/**
 * The version a build of HEAD reports.
 *
 * It needs the history back to the last release. A shallow clone is refused
 * whatever its depth: git shows its oldest commit as one with no parent, which
 * is what the commit that set the version can look like, so an edge build
 * would call itself a release.
 *
 * A lowered version is refused too, as a revert of a release commit leaves it:
 * the later code would call itself the older release.
 *
 * @param {{ cwd: string }} options the repository's root
 * @returns {string} `X.Y.Z` or `X.Y.(Z+1)-edge.<n>`
 */
function versionAtHead({ cwd }) {
  if (git(cwd, ['rev-parse', '--is-shallow-repository'], 'the repository') !== 'false') {
    throw new Error('this is a shallow clone, which cannot say what the last release was. Fetch the whole history');
  }

  const release = releaseCommit(cwd);
  const version = versionAt(cwd, 'HEAD');
  const edge = `${nextPatch(version)}-edge`;
  const before = versionBefore(cwd, release);
  if (isLower(version, before)) {
    throw new Error(
      `commit ${release} lowered the version in package.json from ${before} to ${version}. Restore ${before}`,
    );
  }

  const start = countedFrom(cwd, release, version);
  const merges = Number(git(cwd, ['rev-list', '--first-parent', '--count', `${start}..HEAD`], 'the history'));

  return merges === 0 ? version : `${edge}.${merges}`;
}

module.exports = { versionAtHead };
