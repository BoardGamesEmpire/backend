import { compare, Range, SemVer } from 'semver';
import { z } from 'zod';
import { quoteUntrustedText } from '../untrusted-text.js';
import type { AdvisoryFinding, AdvisorySeverity } from './advisory.types.js';
import { ADVISORY_SEVERITIES } from './advisory.types.js';
import type { LockedPackages } from './locked-packages.js';

export type AdvisoryMatch =
  | { readonly findings: readonly AdvisoryFinding[]; readonly kind: 'matched' }
  | { readonly detail: string; readonly kind: 'malformed' };

/**
 * The most comparisons of a locked version with an advisory's range that one
 * answer may need. Matching runs on the event loop, outside the request's
 * deadline, and a lockfile within its size limit can hold hundreds of
 * thousands of versions of one package: against a few dozen advisories that
 * blocks the server for tens of seconds and builds findings too large to
 * serialize (#1095). Comparisons are counted rather than findings, since a
 * version that doesn't match costs as much. Past the limit the answer is
 * malformed, so the check fails; findings are never cut short.
 */
export const ADVISORY_COMPARISONS_MAX = 20_000;

const TITLE_MAX_LENGTH = 300;

/** Control characters, and lone surrogates, which the database refuses to store in JSON. */
const UNPRINTABLE = /[\p{Cc}\p{Cs}]/gu;

/** npm's bulk answer: for each package asked about that has any, its advisories. */
const answerSchema = z.record(
  z.string(),
  z.array(
    z.looseObject({
      severity: z.enum(ADVISORY_SEVERITIES),
      title: z.string(),
      url: z.string(),
      vulnerable_versions: z.string(),
    }),
  ),
);

const malformed = (detail: string): AdvisoryMatch => ({ kind: 'malformed', detail });

/**
 * Strict on purpose: semver's loose mode drops any part of a range it cannot
 * read and matches the rest, which would hide a finding (#1095).
 */
const readRange = (text: string): Range | null => {
  try {
    return new Range(text, { includePrerelease: true });
  } catch {
    return null;
  }
};

/** The link as the URL parser writes it, or null unless it is a plain https link. */
const readAdvisoryUrl = (text: string): string | null => {
  let url: URL;

  try {
    url = new URL(text);
  } catch {
    return null;
  }

  return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null;
};

/** By code points, so a cut never leaves half a character. */
const readTitle = (title: string): string =>
  Array.from(title.replace(UNPRINTABLE, ' ')).slice(0, TITLE_MAX_LENGTH).join('');

const rankOf = (severity: AdvisorySeverity): number => ADVISORY_SEVERITIES.indexOf(severity);

const byText = (first: string, second: string): number => {
  if (first === second) {
    return 0;
  }

  return first < second ? -1 : 1;
};

const bySeverityNameVersion = (first: AdvisoryFinding, second: AdvisoryFinding): number =>
  rankOf(second.severity) - rankOf(first.severity) ||
  byText(first.packageName, second.packageName) ||
  compare(first.version, second.version, { loose: true });

/**
 * The advisories in npm's answer that affect a locked version (#1095). An
 * answer with anything unreadable in it is malformed as a whole, never a
 * shorter list of findings.
 */
export const matchAdvisories = (packages: LockedPackages, answer: unknown): AdvisoryMatch => {
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) {
    return malformed('it is not a list of advisories for each package');
  }

  const findings: AdvisoryFinding[] = [];
  let comparisons = 0;

  for (const [packageName, advisories] of Object.entries(parsed.data)) {
    const versions = packages.get(packageName) ?? [];

    for (const advisory of advisories) {
      const range = readRange(advisory.vulnerable_versions);
      if (range === null) {
        return malformed(
          `an advisory has a version range that cannot be read: ${quoteUntrustedText(advisory.vulnerable_versions)}`,
        );
      }

      const advisoryUrl = readAdvisoryUrl(advisory.url);
      if (advisoryUrl === null) {
        return malformed('an advisory has a link that is not a plain https link');
      }

      comparisons += versions.length;
      if (comparisons > ADVISORY_COMPARISONS_MAX) {
        return malformed(`it needs more than ${ADVISORY_COMPARISONS_MAX} version comparisons`);
      }

      for (const version of versions) {
        // Parsed loosely, as the lockfile was: the strict range would answer
        // false for a version only loose mode reads.
        if (range.test(new SemVer(version, { loose: true }))) {
          findings.push({
            advisoryUrl,
            packageName,
            severity: advisory.severity,
            title: readTitle(advisory.title),
            version,
          });
        }
      }
    }
  }

  return { kind: 'matched', findings: findings.sort(bySeverityNameVersion) };
};

/** Distinct names with a High or Critical finding, sorted. */
export const packagesToReenter = (findings: readonly AdvisoryFinding[]): readonly string[] => {
  const names = findings
    .filter(({ severity }) => rankOf(severity) >= rankOf('high'))
    .map(({ packageName }) => packageName);

  return [...new Set(names)].sort(byText);
};
