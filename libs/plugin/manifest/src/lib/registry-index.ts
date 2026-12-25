import { z } from 'zod';
import type { PluginReleaseChannelValue, RegistrySchemaVersion } from './constants.js';
import {
  PLUGIN_CATEGORIES,
  PLUGIN_RELEASE_CHANNELS,
  PLUGIN_SLUG_PATTERN,
  REGISTRY_SCHEMA_VERSIONS,
} from './constants.js';
import { isPlainJsonObject } from './is-plain-json-object.js';
import { isWellFormedBcp47, localizedStringSchema } from './localized-string.js';
import { isCanonicalVersion, newestVersion } from './version-order.js';

/**
 * The plugin registry's `index.json` (#1097): one document holding the
 * registry's own fields and its entries (#84's "Registry manifest" and
 * "Per-plugin entry shape"). It lives in the framework-free manifest lib so the
 * registry repository's CI (#1098) and the update check (#1099) read it with
 * the same code the server does.
 *
 * Unlike the plugin manifest, whose objects are strict, every object here
 * strips the fields it does not know: within one `registrySchemaVersion` a
 * registry can grow without breaking an older server, and only a breaking
 * change bumps the version.
 *
 * A registry is a convenience, not a gate, and one bad entry must not hide the
 * rest: `parseRegistryIndex` skips a malformed entry, or a malformed release,
 * and reports what it skipped. Only a document that is not an index at all, or
 * has a version this server cannot read, is refused whole.
 */

const sha256Schema = z
  .string()
  .toLowerCase()
  .regex(/^[0-9a-f]{64}$/, 'must be 64 hexadecimal characters');

const isHttpUrl = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }

  const { protocol } = new URL(value);

  return protocol === 'http:' || protocol === 'https:';
};

const httpUrlSchema = z.string().refine(isHttpUrl, { message: 'must be an http or https URL' });

/**
 * Localized text, refined so a map has at least one key that is a well-formed
 * language tag. `resolveLocalizedString` throws on a map with none, so such an
 * entry is malformed at parse and browsing never reaches the throw (#1097).
 */
const registryLocalizedStringSchema = localizedStringSchema.refine(
  (value) => typeof value === 'string' || Object.keys(value).some(isWellFormedBcp47),
  { message: 'must have at least one key that is a well-formed language tag' },
);

/** A release before its version is judged, so a bad version is reported apart from a bad shape. */
const releaseShapeSchema = z.object({
  version: z.string().min(1),
  tarballUrl: httpUrlSchema,
  sha256: sha256Schema,
});

/**
 * One release of a plugin on one release channel. The version must be the
 * canonical form semver prints, as a manifest's must (#318).
 */
export const registryReleaseSchema = releaseShapeSchema.extend({
  version: z.string().refine(isCanonicalVersion, { message: 'must be a canonical semver version, like 1.2.0' }),
});

export type RegistryRelease = z.infer<typeof registryReleaseSchema>;

const registryEntryBaseSchema = z.object({
  slug: z.string().regex(PLUGIN_SLUG_PATTERN),
  displayName: registryLocalizedStringSchema,
  description: registryLocalizedStringSchema,
  author: z.object({
    name: z.string().min(1),
    githubHandle: z.string().min(1).optional(),
    securityContact: z.string().min(1).optional(),
  }),
  category: z.enum(PLUGIN_CATEGORIES),
  /**
   * What the registry says. The server shows the badge only when the registry
   * source is official as well (#1097), so a third-party registry cannot badge
   * its own entries.
   */
  official: z.boolean().default(false),
  deprecated: z.boolean().default(false),
  sourceUrl: httpUrlSchema.optional(),
  homepageUrl: httpUrlSchema.optional(),
  licenseSpdx: z.string().min(1).optional(),
  manifestUrl: httpUrlSchema.optional(),
});

/** A registry entry as the index lists it; the releases are keyed by release channel. */
export const registryEntrySchema = registryEntryBaseSchema.extend({
  releases: z.partialRecord(z.enum(PLUGIN_RELEASE_CHANNELS), registryReleaseSchema),
});

export type RegistryEntry = z.infer<typeof registryEntrySchema>;

/** The registry-level fields, everything in the document but the list of entries. */
const registryHeaderSchema = z.object({
  registrySchemaVersion: z.literal(REGISTRY_SCHEMA_VERSIONS),
  slug: z.string().regex(PLUGIN_SLUG_PATTERN),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  generatedAt: z.string().min(1).optional(),
});

/**
 * The whole document. `plugins` on the wire (#84's body) and `entries` once
 * parsed; each entry of this schema is strict about shape, while
 * `parseRegistryIndex` is the lenient reader that skips what fails.
 */
export const registryIndexSchema = registryHeaderSchema.extend({
  plugins: z.array(registryEntrySchema),
});

export interface RegistryIndex {
  readonly description?: string | undefined;
  readonly entries: RegistryEntry[];
  readonly generatedAt?: string | undefined;
  readonly name: string;
  readonly registrySchemaVersion: RegistrySchemaVersion;
  readonly slug: string;
}

export type RegistrySkip =
  | { issues: string[]; kind: 'entry'; position: number; slug: string | null }
  | {
      channel: string;
      kind: 'release';
      reason: 'unknown-channel' | 'malformed' | 'version-not-canonical';
      slug: string;
    }
  | { kind: 'duplicate'; position: number; slug: string };

export type RegistryIndexParse =
  | { index: RegistryIndex; kind: 'parsed'; skipped: RegistrySkip[] }
  | { kind: 'unsupported'; registrySchemaVersion: number }
  | { issues: string[]; kind: 'malformed' };

const isReleaseChannel = (channel: string): channel is PluginReleaseChannelValue =>
  PLUGIN_RELEASE_CHANNELS.some((known) => known === channel);

const describeIssues = (error: z.ZodError): string[] =>
  error.issues.map((issue) => {
    const path = issue.path.map(String).join('.');

    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });

interface SortedReleases {
  readonly kept: Partial<Record<PluginReleaseChannelValue, RegistryRelease>>;
  readonly skipped: RegistrySkip[];
}

/**
 * Keeps each release that is on a known channel, well formed and canonically
 * versioned. A release that is not is skipped and reported, and the entry's
 * other releases stay (#1097).
 */
const sortReleases = (slug: string, rawReleases: Record<string, unknown>): SortedReleases => {
  const kept: Partial<Record<PluginReleaseChannelValue, RegistryRelease>> = {};
  const skipped: RegistrySkip[] = [];

  for (const [channel, value] of Object.entries(rawReleases)) {
    if (!isReleaseChannel(channel)) {
      skipped.push({ kind: 'release', slug, channel, reason: 'unknown-channel' });
      continue;
    }

    const shape = releaseShapeSchema.safeParse(value);
    if (!shape.success) {
      skipped.push({ kind: 'release', slug, channel, reason: 'malformed' });
      continue;
    }

    if (!isCanonicalVersion(shape.data.version)) {
      skipped.push({ kind: 'release', slug, channel, reason: 'version-not-canonical' });
      continue;
    }

    kept[channel] = shape.data;
  }

  return { kept, skipped };
};

/**
 * Reads a fetched index body.
 *
 * - Not an object: `malformed`. A captive portal's HTML, a JSON array or an
 *   empty body each land here, never in an exception.
 * - An object with no `registrySchemaVersion`, or one that is not a number:
 *   `malformed`.
 * - A number this server cannot read: `unsupported`, and no entry is read.
 * - A bad header, or `plugins` not a list: `malformed`.
 * - Otherwise `parsed`, with each bad entry or release left out and listed in
 *   `skipped`. A repeated slug keeps the first entry, so a browse never shows
 *   two rows for one plugin. An entry may keep no releases at all, and an index
 *   may list no plugins.
 */
export const parseRegistryIndex = (body: unknown): RegistryIndexParse => {
  if (!isPlainJsonObject(body)) {
    return { kind: 'malformed', issues: ['index is not an object'] };
  }

  // An object with no version, or one that is no number, is not an index at
  // all (a proxy's error body, say), so it is malformed. `unsupported` is for
  // a number from a newer format, and tells a server admin to update (#1097).
  const version = body['registrySchemaVersion'];
  if (version === undefined) {
    return { kind: 'malformed', issues: ['registrySchemaVersion: missing'] };
  }

  if (typeof version !== 'number') {
    return { kind: 'malformed', issues: ['registrySchemaVersion: not a number'] };
  }

  if (!REGISTRY_SCHEMA_VERSIONS.some((supported) => supported === version)) {
    return { kind: 'unsupported', registrySchemaVersion: version };
  }

  const header = registryHeaderSchema.safeParse(body);
  const rawEntries = body['plugins'];
  const issues = header.success ? [] : describeIssues(header.error);

  if (!Array.isArray(rawEntries)) {
    issues.push('plugins: expected a list');
  }

  if (!header.success || !Array.isArray(rawEntries)) {
    return { kind: 'malformed', issues };
  }

  const entries: RegistryEntry[] = [];
  const skipped: RegistrySkip[] = [];
  const seen = new Set<string>();

  rawEntries.forEach((raw: unknown, position) => {
    const slug = isPlainJsonObject(raw) && typeof raw['slug'] === 'string' ? raw['slug'] : null;
    const rawReleases = isPlainJsonObject(raw) ? raw['releases'] : undefined;

    if (isPlainJsonObject(raw) && rawReleases !== undefined && !isPlainJsonObject(rawReleases)) {
      skipped.push({ kind: 'entry', position, slug, issues: ['releases: expected an object'] });
      return;
    }

    const releases = sortReleases(slug ?? '', isPlainJsonObject(rawReleases) ? rawReleases : {});
    const entry = registryEntrySchema.safeParse(isPlainJsonObject(raw) ? { ...raw, releases: releases.kept } : raw);

    if (!entry.success) {
      skipped.push({ kind: 'entry', position, slug, issues: describeIssues(entry.error) });
      return;
    }

    if (seen.has(entry.data.slug)) {
      skipped.push({ kind: 'duplicate', position, slug: entry.data.slug });
      return;
    }

    seen.add(entry.data.slug);
    entries.push(entry.data);
    skipped.push(...releases.skipped);
  });

  const { registrySchemaVersion, slug, name, description, generatedAt } = header.data;

  return {
    kind: 'parsed',
    index: { registrySchemaVersion, slug, name, description, generatedAt, entries },
    skipped,
  };
};

/** The channels an entry has releases on, in `PLUGIN_RELEASE_CHANNELS` order. */
export const entryChannels = (entry: RegistryEntry): PluginReleaseChannelValue[] =>
  PLUGIN_RELEASE_CHANNELS.filter((channel) => entry.releases[channel] !== undefined);

/** A release an entry has, on the release channel it is on. */
export interface ListedRelease {
  readonly channel: PluginReleaseChannelValue;

  /** Whether the channel is one of the enabled ones; only those install (#1101). */
  readonly enabled: boolean;

  readonly release: RegistryRelease;
}

/**
 * Every release of an entry, in `PLUGIN_RELEASE_CHANNELS` order, those on
 * channels that aren't enabled too, so a server admin can see what a channel
 * holds before switching it on (#1101).
 */
export const listedReleases = (
  entry: RegistryEntry,
  enabled: ReadonlySet<PluginReleaseChannelValue>,
): ListedRelease[] =>
  entryChannels(entry).flatMap((channel) => {
    const release = entry.releases[channel];

    return release === undefined ? [] : [{ channel, enabled: enabled.has(channel), release }];
  });

/**
 * The release a server offers for an entry: the newest by version among the
 * releases on an enabled channel, or null when none is. The channel alone
 * decides what is offered, so a prerelease version on `stable` is offered like
 * any other (#84). Channels are tried in `PLUGIN_RELEASE_CHANNELS` order and
 * `newestVersion` keeps the first of equal versions, so `stable` wins a tie.
 */
export const offeredRelease = (
  entry: RegistryEntry,
  enabled: ReadonlySet<PluginReleaseChannelValue>,
): { channel: PluginReleaseChannelValue; release: RegistryRelease } | null => {
  const candidates = listedReleases(entry, enabled)
    .filter((listed) => listed.enabled)
    .map(({ channel, release }) => ({ channel, release }));

  return newestVersion(candidates, (candidate) => candidate.release.version) ?? null;
};
