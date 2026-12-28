import { compare, gt, satisfies, valid } from 'semver';

/**
 * Plugin versions are ordered here and nowhere else, never with `>`,
 * `localeCompare`, `sort()` or a Prisma `orderBy`: a string comparison puts
 * '1.10.0' before '1.9.0' (#318). Prereleases are ordered, not filtered: the
 * release channel alone decides which plugin releases a server is offered.
 */

/**
 * True when `version` is already in the form semver prints it: no leading `v`
 * or `=`, no surrounding whitespace, no build metadata. A version that is not
 * readable at all is not canonical either.
 */
export const isCanonicalVersion = (version: string): boolean => {
  return valid(version) === version;
};

/**
 * Semver precedence, ascending: -1 when `a` ranks below `b`, 0 when equal,
 * 1 when above. Prerelease identifiers compare numerically, so
 * '1.10.0-beta.10' ranks above '1.10.0-beta.2', and both rank below '1.10.0'.
 * Throws a `TypeError` on a version semver cannot read; callers validate first.
 *
 * Sort newest first with `compareVersions(b, a)`.
 */
export const compareVersions = (a: string, b: string): -1 | 0 | 1 => {
  return compare(a, b);
};

/**
 * True when `candidate` ranks strictly above `current`. Throws like
 * `compareVersions`.
 */
export const isNewerVersion = (candidate: string, current: string): boolean => {
  return gt(candidate, current);
};

/**
 * The item with the highest version, the first among equals, or `undefined`
 * for an empty list.
 */
export const newestVersion = <T>(items: readonly T[], versionOf: (item: T) => string): T | undefined => {
  let newest: T | undefined;

  for (const item of items) {
    if (newest === undefined || compareVersions(versionOf(item), versionOf(newest)) > 0) {
      newest = item;
    }
  }

  return newest;
};

/**
 * Whether this server's version is inside a `bgeCompat` range, for a manifest
 * and a release alike (#1099). A prerelease of the server counts: a
 * prerelease is what runs before its release, and a plain range would refuse
 * every plugin on it.
 */
export const satisfiesBgeCompat = (bgeVersion: string, range: string): boolean => {
  return satisfies(bgeVersion, range, { includePrerelease: true });
};
