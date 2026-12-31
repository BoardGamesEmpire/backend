'use strict';

const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * The patch after a release: `0.5.0` gives `0.5.1`. A build that isn't a release
 * reports a prerelease of it (#2076). That ranks above the last release and
 * below the next one, whichever part of the version the next one raises, so a
 * plugin made for the last release and later patches runs on it.
 *
 * Only a plain `X.Y.Z` counts up. A release candidate in package.json (#2067)
 * would need a rule of its own.
 *
 * It uses no package, because `history.js` runs where nothing is installed.
 *
 * @param {string} release
 * @returns {string}
 */
function nextPatch(release) {
  const match = RELEASE.exec(release);
  if (match === null) {
    throw new Error(`package.json's version, ${JSON.stringify(release)}, is not a plain X.Y.Z`);
  }

  const [, major, minor, patch] = match;

  return `${major}.${minor}.${Number(patch) + 1}`;
}

/**
 * Whether `version` comes before `other`, both plain `X.Y.Z`. Anything else
 * can't be ranked here, and answers false.
 *
 * @param {string} version
 * @param {unknown} other
 * @returns {boolean}
 */
function isLower(version, other) {
  const [left, right] = [version, other].map((each) => RELEASE.exec(each)?.slice(1).map(Number));
  if (left === undefined || right === undefined) {
    return false;
  }

  const differs = left.findIndex((part, index) => part !== right[index]);

  return differs !== -1 && left[differs] < right[differs];
}

module.exports = { isLower, nextPatch };
