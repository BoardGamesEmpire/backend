import type { I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { StoredAdvisoryCheck } from '@bge/plugin-artifacts';
import { advisoryRequirements } from '@bge/plugin-artifacts';
import type { AdvisoryFailure, AdvisoryOutcome } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactAdvisoryCheckDto } from './dto/plugin-artifact.response';

/**
 * One code and one message for each thing an advisory check can have come to
 * (#1095). The keys are spelled out, so a renamed one fails the type check.
 */
interface AdvisoryCopy {
  readonly code: string;
  readonly key: I18nPath;
}

const CHECKED_NONE: AdvisoryCopy = {
  code: 'PLUGIN_ADVISORY_CHECKED_NONE',
  key: 'errors.plugin.advisory_checked_none',
};

const CHECKED_FOUND: AdvisoryCopy = {
  code: 'PLUGIN_ADVISORY_CHECKED_FOUND',
  key: 'errors.plugin.advisory_checked_found',
};

const UNASKED_COPY: Readonly<Record<Exclude<AdvisoryOutcome, 'Checked' | 'Failed'>, AdvisoryCopy>> = {
  NoLockfile: { code: 'PLUGIN_ADVISORY_NO_LOCKFILE', key: 'errors.plugin.advisory_no_lockfile' },
  NothingToCheck: { code: 'PLUGIN_ADVISORY_NOTHING_TO_CHECK', key: 'errors.plugin.advisory_nothing_to_check' },
};

const FAILURE_COPY: Readonly<Record<AdvisoryFailure, AdvisoryCopy>> = {
  LockfileUnreadable: {
    code: 'PLUGIN_ADVISORY_LOCKFILE_UNREADABLE',
    key: 'errors.plugin.advisory_failed_lockfile_unreadable',
  },
  BlockedByPolicy: {
    code: 'PLUGIN_ADVISORY_BLOCKED_BY_POLICY',
    key: 'errors.plugin.advisory_failed_blocked_by_policy',
  },
  Unreachable: { code: 'PLUGIN_ADVISORY_UNREACHABLE', key: 'errors.plugin.advisory_failed_unreachable' },
  Timeout: { code: 'PLUGIN_ADVISORY_TIMEOUT', key: 'errors.plugin.advisory_failed_timeout' },
  UpstreamStatus: {
    code: 'PLUGIN_ADVISORY_UPSTREAM_STATUS',
    key: 'errors.plugin.advisory_failed_upstream_status',
  },
  MalformedAnswer: {
    code: 'PLUGIN_ADVISORY_MALFORMED_ANSWER',
    key: 'errors.plugin.advisory_failed_malformed_answer',
  },
};

/** Every reason a check can have failed for, as OpenAPI lists them. */
export const ADVISORY_FAILURES = Object.keys(FAILURE_COPY);

/** Every code an advisory check can carry, as OpenAPI lists them. */
export const ADVISORY_CHECK_CODES: readonly string[] = [
  CHECKED_NONE,
  CHECKED_FOUND,
  ...Object.values(UNASKED_COPY),
  ...Object.values(FAILURE_COPY),
].map(({ code }) => code);

const copyFor = ({ failure, findings, outcome }: StoredAdvisoryCheck): AdvisoryCopy => {
  switch (outcome) {
    case 'Checked':
      return findings === null || findings.length === 0 ? CHECKED_NONE : CHECKED_FOUND;

    case 'Failed':
      // A failed check always has its reason: a database constraint holds the two together.
      return FAILURE_COPY[failure ?? 'Unreachable'];

    case 'NoLockfile':
    case 'NothingToCheck':
      return UNASKED_COPY[outcome];
  }
};

/**
 * An artifact's stored advisory check as the artifact read answers it (#1095):
 * what it came to, in words for the request's locale, and what installing or
 * staging the artifact needs confirmed.
 */
export const presentAdvisoryCheck = (check: StoredAdvisoryCheck): PluginArtifactAdvisoryCheckDto => {
  const { code, key } = copyFor(check);
  const { packagesToReenter, skipConfirmationRequired } = advisoryRequirements(check);

  return {
    outcome: check.outcome,
    code,
    message: t(key, { upstreamStatus: check.upstreamStatus }),
    failure: check.failure,
    upstreamStatus: check.upstreamStatus,
    checkedAt: check.checkedAt,
    findings: check.findings === null ? null : [...check.findings],
    packagesToReenter: [...packagesToReenter],
    skipConfirmationRequired,
  };
};
