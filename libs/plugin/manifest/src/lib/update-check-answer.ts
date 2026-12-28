import { isPlainJsonObject } from './is-plain-json-object.js';
import type { ChannelReleases } from './release.js';
import { isReleaseChannel, readRelease } from './release.js';

/**
 * What a plugin author's `updateCheck` address answers (#84, #1099): one
 * release naming its `channel`, or a map of releases keyed by channel. A
 * release names its version `latestVersion`; the rest of it is read as a
 * registry's release is.
 */

export interface UpdateCheckSkip {
  /** As the answer wrote it, so a consumer quotes it before logging it. */
  channel: string;

  reason: 'unknown-channel' | 'malformed' | 'version-not-canonical';
}

export type UpdateCheckAnswerParse =
  { kind: 'parsed'; releases: ChannelReleases; skipped: UpdateCheckSkip[] } | { issues: string[]; kind: 'malformed' };

/** A release as the answer writes it; `channel` is the key it has to be on, or absent. */
type AnswerRelease = readonly [channel: string, value: unknown];

/**
 * The releases an answer holds, or null when it names no channel for the
 * single release it is.
 */
const answerReleases = (body: Record<string, unknown>): readonly AnswerRelease[] | null => {
  if (!Object.hasOwn(body, 'latestVersion')) {
    return Object.entries(body);
  }

  const { channel } = body;

  return typeof channel === 'string' ? [[channel, body]] : null;
};

/**
 * Reads an update-check answer. An answer with no readable release is
 * `malformed`, never "up to date": a captive portal can answer with valid JSON
 * (#1099). Fields the answer doesn't know are ignored.
 */
export const parseUpdateCheckAnswer = (body: unknown): UpdateCheckAnswerParse => {
  if (!isPlainJsonObject(body)) {
    return { kind: 'malformed', issues: ['the answer is not an object'] };
  }

  const answered = answerReleases(body);
  if (answered === null) {
    return { kind: 'malformed', issues: ['channel: missing'] };
  }

  const releases: ChannelReleases = {};
  const skipped: UpdateCheckSkip[] = [];

  for (const [channel, value] of answered) {
    if (!isReleaseChannel(channel)) {
      skipped.push({ channel, reason: 'unknown-channel' });
      continue;
    }

    if (!isPlainJsonObject(value) || (value['channel'] !== undefined && value['channel'] !== channel)) {
      skipped.push({ channel, reason: 'malformed' });
      continue;
    }

    const read = readRelease({ ...value, version: value['latestVersion'] });
    if (read.kind === 'skipped') {
      skipped.push({ channel, reason: read.reason });
      continue;
    }

    releases[channel] = read.release;
  }

  if (Object.keys(releases).length === 0) {
    const reasons = [...new Set(skipped.map((skip) => skip.reason))].join(', ');

    return { kind: 'malformed', issues: [`no release this server can read${reasons === '' ? '' : ` (${reasons})`}`] };
  }

  return { kind: 'parsed', releases, skipped };
};
