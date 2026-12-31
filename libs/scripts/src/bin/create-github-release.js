#!/usr/bin/env node
'use strict';
/**
 * Entrypoint for github-release in ci.yml (#601): creates a release's GitHub
 * Release, once publish has tagged its images.
 *
 *   node create-github-release.js v0.4.1
 *
 * It reads GITHUB_REPOSITORY, GITHUB_API_URL and GH_TOKEN, which needs to write
 * the repository's contents, and runs the runner's own `gh`. A Release that
 * already exists is left as it is, so a re-run creates only one that an earlier
 * attempt missed, and notes a person has edited stand.
 *
 * Every release is a pre-release and none is marked latest, until there is a
 * stable channel to mark (#2067). GitHub writes the notes, from the pull requests
 * merged since the start `release/rules.js` names.
 */
const { execFileSync } = require('node:child_process');

const { listReleases } = require('../image-tags/github');
const { RELEASE_TAG } = require('../image-tags/rules');
const { annotate, requiredEnv } = require('../image-tags/workflow');
const { notesStart } = require('../release/rules');

/** Goes above GitHub's own notes (#1745). */
const LICENSE_NOTE =
  '**License:** this repository has no license yet. ' +
  'https://github.com/BoardGamesEmpire/backend/issues/1745 tracks choosing one.';

async function main() {
  const [tag] = process.argv.slice(2);
  if (!RELEASE_TAG.test(tag ?? '')) {
    throw new Error(`name the release's tag, as vX.Y.Z, not ${tag}`);
  }

  const repository = requiredEnv('GITHUB_REPOSITORY');
  const releases = await listReleases({
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    repository,
    token: requiredEnv('GH_TOKEN'),
  });
  if (releases.some((release) => release.tag_name === tag)) {
    annotate('notice', `${tag} already has a Release, so it stays as it is`);
    return;
  }

  const start = notesStart({ tag, releases });
  const args = ['release', 'create', tag, '--repo', repository, '--title', tag, '--notes', LICENSE_NOTE];
  // --verify-tag refuses a tag GitHub doesn't have, rather than create one.
  args.push('--generate-notes', '--verify-tag', '--prerelease', '--latest=false');
  if (start !== null) {
    args.push('--notes-start-tag', start);
  }

  const url = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000 });
  annotate('notice', `created ${tag}'s Release, with notes from ${start ?? 'the start'}: ${url.trim()}`);
}

main().catch((error) => {
  annotate('error', error.message);
  process.exitCode = 1;
});
