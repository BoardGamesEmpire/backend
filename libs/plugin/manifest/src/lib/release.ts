import { validRange } from 'semver';
import { z } from 'zod';
import type { PluginReleaseChannelValue } from './constants.js';
import { PLUGIN_RELEASE_CHANNELS } from './constants.js';
import { isCanonicalVersion } from './version-order.js';

/**
 * One release of a plugin, as a plugin registry's entry and a plugin author's
 * update-check answer both write it (#1099), so the two are read by one set of
 * rules. Objects strip the fields they don't know, as the index does (#1097).
 */

/** Release notes are cut to this many UTF-16 units, never refused (#1099). */
export const RELEASE_NOTES_MAX_LENGTH = 10_000;

/** A security advisory is cut to this many UTF-16 units, never refused (#1099). */
export const SECURITY_ADVISORY_MAX_LENGTH = 2_000;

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

export const httpUrlSchema = z.string().refine(isHttpUrl, { message: 'must be an http or https URL' });

/** Half of a surrogate pair on its own, which Postgres refuses to store. */
const LONE_SURROGATE = /\p{Cs}/u;

const namesUser = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }

  const { password, username } = new URL(value);

  return username !== '' || password !== '';
};

/**
 * A release is kept on the plugin's row once the update check finds it, so a
 * link a database can't store is refused here, not at the write (#1099). So is
 * one with a username or password in it, which the server refuses to download:
 * it would be offered and then not install.
 */
const releaseUrlSchema = httpUrlSchema
  .refine((value) => !value.includes('\0') && !LONE_SURROGATE.test(value), {
    message: 'must not hold a NUL or half a character',
  })
  .refine((value) => !namesUser(value), { message: 'must not hold a username or password' });

/** A carriage return, with the newline after it if there is one. */
const LINE_BREAK = /\r\n?/g;

/** Every control character and lone surrogate, but for the newline and tab that give text its structure. */
const UNPRINTABLE = /(?![\n\t])[\p{Cc}\p{Cs}]/gu;

const HALF_CHARACTER_AT_END = /[\uD800-\uDBFF]$/;

/**
 * Text from a registry or an author, ready to keep: lines end in a newline, no
 * other control characters, no whitespace around it, cut to `maxLength` without
 * halving an emoji, and absent when blank. It is trimmed before it is measured,
 * so padding can't push the words off the end. Long text is cut rather than
 * refused, so an advisory isn't lost for its length (#1099).
 */
const readText = (value: string | null | undefined, maxLength: number): string | undefined => {
  const text = (value ?? '').replace(LINE_BREAK, '\n').replace(UNPRINTABLE, '').trim();
  const cut = text.length > maxLength ? text.slice(0, maxLength).replace(HALF_CHARACTER_AT_END, '').trimEnd() : text;

  return cut === '' ? undefined : cut;
};

const releaseTextSchema = (maxLength: number) =>
  z
    .string()
    .nullish()
    .transform((value) => readText(value, maxLength))
    .optional();

/** The BGE versions a release runs on, without the whitespace around them. Blank or null reads as absent. */
const bgeCompatSchema = z
  .string()
  .nullish()
  .transform((value) => value?.trim() || undefined)
  .refine((value) => value === undefined || validRange(value) !== null, { message: 'must be a semver range' })
  .optional();

/** A release before its version is judged, so a bad version is reported apart from a bad shape. */
const releaseShapeSchema = z.object({
  bgeCompat: bgeCompatSchema,
  releaseNotes: releaseTextSchema(RELEASE_NOTES_MAX_LENGTH),
  securityAdvisory: releaseTextSchema(SECURITY_ADVISORY_MAX_LENGTH),
  sha256: sha256Schema,
  tarballUrl: releaseUrlSchema,
  version: z.string().min(1),
});

/**
 * One release of a plugin on one release channel. The version must be the
 * canonical form semver prints, as a manifest's must (#318).
 */
export const pluginReleaseSchema = releaseShapeSchema.extend({
  version: z.string().refine(isCanonicalVersion, { message: 'must be a canonical semver version, like 1.2.0' }),
});

export type PluginRelease = z.infer<typeof pluginReleaseSchema>;

/** A plugin's releases, keyed by release channel. */
export type ChannelReleases = Partial<Record<PluginReleaseChannelValue, PluginRelease>>;

export const isReleaseChannel = (channel: string): channel is PluginReleaseChannelValue =>
  PLUGIN_RELEASE_CHANNELS.some((known) => known === channel);

export type ReleaseRead =
  { kind: 'read'; release: PluginRelease } | { kind: 'skipped'; reason: 'malformed' | 'version-not-canonical' };

/** Reads one release, saying which of the two ways it fails when it does. */
export const readRelease = (value: unknown): ReleaseRead => {
  const shape = releaseShapeSchema.safeParse(value);
  if (!shape.success) {
    return { kind: 'skipped', reason: 'malformed' };
  }

  if (!isCanonicalVersion(shape.data.version)) {
    return { kind: 'skipped', reason: 'version-not-canonical' };
  }

  return { kind: 'read', release: shape.data };
};
