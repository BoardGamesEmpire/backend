'use strict';
/**
 * Where a release's notes start (#601), kept apart from the calls that list the
 * Releases and create one, in `src/bin/create-github-release.js`, so that tests
 * can drive it.
 */
const { RELEASE_TAG } = require('../image-tags/rules');

/** The first release. It was tagged by hand, and is the only one with nothing before it. */
const FIRST_RELEASE = 'v0.1.0';

/** A release tag's `[major, minor, patch]`, or null for any other tag. */
function parts(tag) {
  return RELEASE_TAG.exec(tag)?.slice(1).map(Number) ?? null;
}

function compareParts(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The tag a release's notes start at: the newest earlier version that has a
 * GitHub Release, or null for the first release, whose notes cover everything.
 *
 * It is always named. Left to choose, GitHub may start at an official plugin's
 * release, which is a Release of this repository too (#1085). A version that was
 * tagged but never got its Release is passed over, so its changes are listed
 * here instead of nowhere.
 *
 * @param {{ tag: string, releases: { tag_name: string, draft: boolean }[] }} facts
 * @returns {string | null}
 */
function notesStart({ tag, releases }) {
  const version = parts(tag);
  const [newest] = releases
    .filter((release) => !release.draft)
    .map((release) => ({ tag: release.tag_name, version: parts(release.tag_name) }))
    .filter((release) => release.version !== null && compareParts(release.version, version) < 0)
    .sort((a, b) => compareParts(b.version, a.version));

  if (newest !== undefined) {
    return newest.tag;
  }

  if (tag === FIRST_RELEASE) {
    return null;
  }

  throw new Error(
    `no version before ${tag} has a GitHub Release for its notes to start at. Create ${FIRST_RELEASE}'s.`,
  );
}

module.exports = { notesStart };
