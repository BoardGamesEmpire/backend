import type { AdvisoryCheckRecord } from '@bge/plugin';
import { compareExactReentry } from '@bge/plugin';
import { packagesToReenter } from '@boardgamesempire/plugin-analysis';
import { PluginAdvisoryConfirmationError } from '../artifacts.errors';
import type { StoredAdvisoryCheck } from '../store/plugin-artifact.store';

/** What a server admin sends to confirm an artifact's advisory check (#1095). */
export interface AdvisoryConfirmation {
  /** Exact re-entry of every package with a High or Critical advisory. */
  readonly acknowledgeAdvisoryPackages?: readonly string[];

  /** Going on without a check that failed. */
  readonly confirmAdvisorySkip?: boolean;
}

export type AdvisoryConfirmationProblem = 'packages' | 'skip-required' | 'skip-not-needed';

/** What has to be confirmed before an artifact with this check is installed or staged (#1095). */
export const advisoryRequirements = (
  check: StoredAdvisoryCheck,
): { readonly packagesToReenter: readonly string[]; readonly skipConfirmationRequired: boolean } => ({
  packagesToReenter: packagesToReenter(check.findings ?? []),
  skipConfirmationRequired: check.outcome === 'Failed',
});

/**
 * Holds what the server admin confirmed against the check the server has, and
 * answers what the install or update event records (#1095). The two must match
 * exactly: anything missing or extra means the server admin was looking at
 * another result, so it is refused with what is expected now.
 */
export const confirmAdvisoryCheck = (
  slug: string,
  check: StoredAdvisoryCheck,
  given: AdvisoryConfirmation,
): AdvisoryCheckRecord => {
  const required = advisoryRequirements(check);
  const reentry = compareExactReentry(required.packagesToReenter, given.acknowledgeAdvisoryPackages ?? []);
  const skipConfirmed = given.confirmAdvisorySkip === true;
  const refuse = (problem: AdvisoryConfirmationProblem): PluginAdvisoryConfirmationError =>
    new PluginAdvisoryConfirmationError(slug, problem, reentry.expected, reentry.received);

  if (skipConfirmed !== required.skipConfirmationRequired) {
    throw refuse(skipConfirmed ? 'skip-not-needed' : 'skip-required');
  }

  if (!reentry.exact) {
    throw refuse('packages');
  }

  return {
    acknowledgedPackages: reentry.expected,
    checkedAt: check.checkedAt.toISOString(),
    failure: check.failure,
    findings: check.findings,
    outcome: check.outcome,
    skipConfirmed,
    upstreamStatus: check.upstreamStatus,
  };
};
