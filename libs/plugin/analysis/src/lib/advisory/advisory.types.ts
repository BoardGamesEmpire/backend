import { z } from 'zod';

/** The severities npm gives an advisory, least severe first (#1095). */
export const ADVISORY_SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'] as const;
export type AdvisorySeverity = (typeof ADVISORY_SEVERITIES)[number];

/**
 * What became of an advisory check (#1095). Only `Checked` means npm was asked
 * and answered, so only it has findings. `NothingToCheck` is a lockfile with no
 * entry to send, which npm is not asked about.
 */
export type AdvisoryOutcome = 'Checked' | 'NoLockfile' | 'NothingToCheck' | 'Failed';

/** Why an advisory check failed (#1095). */
export type AdvisoryFailure =
  'LockfileUnreadable' | 'BlockedByPolicy' | 'Unreachable' | 'Timeout' | 'UpstreamStatus' | 'MalformedAnswer';

/** One advisory that affects one locked version of one package, as it is stored and answered (#1095). */
export const advisoryFindingSchema = z
  .object({
    advisoryUrl: z.string(),
    packageName: z.string(),
    severity: z.enum(ADVISORY_SEVERITIES),
    title: z.string(),
    version: z.string(),
  })
  .readonly();

export type AdvisoryFinding = z.infer<typeof advisoryFindingSchema>;
