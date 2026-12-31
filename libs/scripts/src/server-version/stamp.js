'use strict';
/**
 * What `generate-bge-version.js` stamps into a build, kept apart from the
 * files it reads and writes so that tests can drive it (#2076).
 */
const { valid } = require('semver');

const { nextPatch } = require('./next-patch');

/**
 * Refuses a version that isn't written exactly as semver writes it. `valid`
 * also takes `v0.5.0`, surrounding spaces and `0.5.0+25`, and answers the
 * version it read out of them. The stamp is written as given, so a build would
 * report one of those as it stands, and it would no longer equal the release.
 */
function requireCanonical(version, source) {
  if (valid(version) !== version) {
    throw new Error(
      `${source}, ${JSON.stringify(version)}, is not canonical semver such as 0.5.0. ` +
        "Checking a plugin manifest's bgeCompat needs one, so it is not stamped into the build",
    );
  }

  return version;
}

/**
 * The server version a build reports. An image build is given it: CI works it
 * out (`history.js`), and someone building a release from its source passes
 * the release. Every other build has no way to know which commit it is, so it
 * calls itself a dev build of the next patch, never a release or an edge build.
 *
 * @param {{ packageVersion: string, buildVersion: string | undefined }} facts
 *   `buildVersion` is BGE_BUILD_VERSION; empty counts as unset, since that is
 *   what the Dockerfile passes on when its own argument is left out
 * @returns {string}
 */
function stampedVersion({ packageVersion, buildVersion }) {
  if (buildVersion === undefined || buildVersion === '') {
    return `${nextPatch(packageVersion)}-dev`;
  }

  return requireCanonical(buildVersion, 'BGE_BUILD_VERSION');
}

/** package.json's version as it stands, for the plugin author CLI: plugin authors target releases. */
function plainVersion(packageVersion) {
  return requireCanonical(packageVersion, "package.json's version");
}

module.exports = { plainVersion, stampedVersion };
