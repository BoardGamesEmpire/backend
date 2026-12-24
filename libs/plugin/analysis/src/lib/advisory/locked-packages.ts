import { valid } from 'semver';
import { z } from 'zod';
import { parseNpmJson } from '../parse-npm-json.js';

/** The locked packages an advisory check asks about: each name with the versions installed (#1095). */
export type LockedPackages = ReadonlyMap<string, readonly string[]>;

export type LockedPackagesResult =
  | { readonly kind: 'read'; readonly packages: LockedPackages }
  | { readonly detail: string; readonly kind: 'unreadable' };

/** The largest `package-lock.json` the advisory check reads (#1095). */
export const LOCKFILE_MAX_BYTES = 16 * 1024 * 1024;

/** The longest name npm publishes a package under. */
export const NPM_PACKAGE_NAME_MAX_LENGTH = 214;

/**
 * npm's rule for a name it could publish, after `validate-npm-package-name`: an
 * optional scope, and parts made only of what `encodeURIComponent` leaves as it
 * is. A pattern rather than that call, which throws on a lone surrogate.
 */
const NAME_PATTERN = /^(?:@[A-Za-z0-9_.!~*'()-]+\/)?[A-Za-z0-9_.!~*'()-]+$/;

/** The first lockfile version with a `packages` map, written by npm 7 and later. */
const MIN_LOCKFILE_VERSION = 2;

const NODE_MODULES = 'node_modules/';

/** The fields of a `packages` entry the check reads; npm records more, which is left alone. */
const lockedEntrySchema = z.looseObject({
  dev: z.boolean().optional(),
  /** True where npm linked a folder dependency instead of copying it. */
  link: z.boolean().optional(),
  /** The package's own name, which npm records where it differs from the folder: a dependency installed under an alias. */
  name: z.string().optional(),
  version: z.string().optional(),
});

const lockfileSchema = z.looseObject({
  lockfileVersion: z.number().int().min(MIN_LOCKFILE_VERSION),
  packages: z.record(z.string(), lockedEntrySchema),
});

const unreadable = (detail: string): LockedPackagesResult => ({ kind: 'unreadable', detail });

const isPublishableName = (name: string): boolean =>
  name.length <= NPM_PACKAGE_NAME_MAX_LENGTH && !/^[._-]/.test(name) && NAME_PATTERN.test(name);

/** The folder a `packages` key installs into, or null for a key outside `node_modules`. */
const installedFolder = (key: string): string | null => {
  const at = key.lastIndexOf(`/${NODE_MODULES}`);
  if (at !== -1) {
    return key.slice(at + NODE_MODULES.length + 1);
  }

  return key.startsWith(NODE_MODULES) ? key.slice(NODE_MODULES.length) : null;
};

/**
 * The packages a `package-lock.json` installs without its development
 * dependencies, as `bge-plugin build` installs them with `--omit=dev`
 * (#1095). Skipped: the plugin itself and anything else outside
 * `node_modules`, `dev` entries, and links. A `devOptional` entry stays: it is
 * also an optional dependency of a regular one, so it is installed.
 *
 * Where a package came from makes no difference, as in `npm audit`: a mirror's
 * packages are npm's own, npm can leave the source out of the lockfile, and
 * whoever wrote the lockfile chose the source, so a skip would be a way around
 * the check.
 *
 * Nothing that is installed is passed over: an entry that can't be read makes
 * the whole lockfile unreadable. The detail never names a package, since it is
 * logged.
 */
export const readLockedPackages = (text: string): LockedPackagesResult => {
  let json: unknown;

  try {
    json = parseNpmJson(text);
  } catch {
    return unreadable('it is not valid JSON');
  }

  const parsed = lockfileSchema.safeParse(json);
  if (!parsed.success) {
    return unreadable(`it is not a lockfile of version ${MIN_LOCKFILE_VERSION} or later with a packages map`);
  }

  const versions = new Map<string, Set<string>>();

  for (const [key, entry] of Object.entries(parsed.data.packages)) {
    const folder = installedFolder(key);
    if (folder === null || entry.dev === true || entry.link === true) {
      continue;
    }

    const name = entry.name ?? folder;
    if (!isPublishableName(name)) {
      return unreadable('an installed entry has a name npm could not publish');
    }

    const version = entry.version === undefined ? null : valid(entry.version, { loose: true });
    if (version === null) {
      return unreadable('an installed entry has no version, or one that is not semver');
    }

    versions.set(name, (versions.get(name) ?? new Set()).add(version));
  }

  return { kind: 'read', packages: new Map([...versions].map(([name, found]) => [name, [...found]])) };
};
