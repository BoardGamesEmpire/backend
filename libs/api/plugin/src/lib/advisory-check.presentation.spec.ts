import type { StoredAdvisoryCheck } from '@bge/plugin-artifacts';
import type { AdvisoryFinding, AdvisorySeverity } from '@boardgamesempire/plugin-analysis';
import { ADVISORY_CHECK_CODES, presentAdvisoryCheck } from './advisory-check.presentation';

const checkedAt = new Date('2026-12-21T10:00:00.000Z');

const finding = (packageName: string, severity: AdvisorySeverity): AdvisoryFinding => ({
  advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
  packageName,
  severity,
  title: 'A problem',
  version: '1.0.0',
});

const check = (overrides: Partial<StoredAdvisoryCheck>): StoredAdvisoryCheck => ({
  checkedAt,
  failure: null,
  findings: null,
  outcome: 'NoLockfile',
  upstreamStatus: null,
  ...overrides,
});

describe('presentAdvisoryCheck (#1095)', () => {
  it.each<[string, Partial<StoredAdvisoryCheck>, string, string]>([
    ['nothing found', { outcome: 'Checked', findings: [] }, 'advisory_checked_none', 'PLUGIN_ADVISORY_CHECKED_NONE'],
    [
      'something found',
      { outcome: 'Checked', findings: [finding('a', 'low')] },
      'advisory_checked_found',
      'PLUGIN_ADVISORY_CHECKED_FOUND',
    ],
    ['no lockfile', { outcome: 'NoLockfile' }, 'advisory_no_lockfile', 'PLUGIN_ADVISORY_NO_LOCKFILE'],
    [
      'nothing to check',
      { outcome: 'NothingToCheck' },
      'advisory_nothing_to_check',
      'PLUGIN_ADVISORY_NOTHING_TO_CHECK',
    ],
    [
      'an unreadable lockfile',
      { outcome: 'Failed', failure: 'LockfileUnreadable' },
      'advisory_failed_lockfile_unreadable',
      'PLUGIN_ADVISORY_LOCKFILE_UNREADABLE',
    ],
    [
      'a refused address',
      { outcome: 'Failed', failure: 'BlockedByPolicy' },
      'advisory_failed_blocked_by_policy',
      'PLUGIN_ADVISORY_BLOCKED_BY_POLICY',
    ],
    [
      'an unreachable npm',
      { outcome: 'Failed', failure: 'Unreachable' },
      'advisory_failed_unreachable',
      'PLUGIN_ADVISORY_UNREACHABLE',
    ],
    ['a timeout', { outcome: 'Failed', failure: 'Timeout' }, 'advisory_failed_timeout', 'PLUGIN_ADVISORY_TIMEOUT'],
    [
      'an error status',
      { outcome: 'Failed', failure: 'UpstreamStatus', upstreamStatus: 503 },
      'advisory_failed_upstream_status',
      'PLUGIN_ADVISORY_UPSTREAM_STATUS',
    ],
    [
      'a malformed answer',
      { outcome: 'Failed', failure: 'MalformedAnswer' },
      'advisory_failed_malformed_answer',
      'PLUGIN_ADVISORY_MALFORMED_ANSWER',
    ],
  ])('says %s with its own code and copy (#1095)', (_case, stored, key, code) => {
    const presented = presentAdvisoryCheck(check(stored));

    expect(presented.code).toBe(code);
    expect(presented.message).toMatchObject({ key: `errors.plugin.${key}` });
    expect(ADVISORY_CHECK_CODES).toContain(code);
  });

  it('gives the copy the status npm answered with (#1095)', () => {
    const presented = presentAdvisoryCheck(
      check({ outcome: 'Failed', failure: 'UpstreamStatus', upstreamStatus: 503 }),
    );

    expect(presented.message).toMatchObject({ args: { upstreamStatus: 503 } });
  });

  it('lists what has to be retyped for findings, and asks for no skip (#1095)', () => {
    const findings = [finding('zeta', 'critical'), finding('a', 'high'), finding('mild', 'moderate')];

    expect(presentAdvisoryCheck(check({ outcome: 'Checked', findings }))).toEqual({
      outcome: 'Checked',
      code: 'PLUGIN_ADVISORY_CHECKED_FOUND',
      message: expect.anything(),
      failure: null,
      upstreamStatus: null,
      checkedAt,
      findings,
      packagesToReenter: ['a', 'zeta'],
      skipConfirmationRequired: false,
    });
  });

  it('asks for a skip when the check failed, with no finding list (#1095)', () => {
    expect(presentAdvisoryCheck(check({ outcome: 'Failed', failure: 'Timeout' }))).toMatchObject({
      findings: null,
      packagesToReenter: [],
      skipConfirmationRequired: true,
    });
  });
});
