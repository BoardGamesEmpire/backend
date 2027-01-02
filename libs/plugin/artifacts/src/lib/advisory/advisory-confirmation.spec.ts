import type { AdvisoryFinding, AdvisorySeverity } from '@boardgamesempire/plugin-analysis';
import { PluginAdvisoryConfirmationError } from '../artifacts.errors';
import type { StoredAdvisoryCheck } from '../store/plugin-artifact.store';
import type { AdvisoryConfirmation, AdvisoryConfirmationProblem } from './advisory-confirmation';
import { confirmAdvisoryCheck } from './advisory-confirmation';

const checkedAt = new Date('2026-12-21T10:00:00.000Z');

const finding = (packageName: string, severity: AdvisorySeverity, version = '1.0.0'): AdvisoryFinding => ({
  advisoryUrl: 'https://github.com/advisories/GHSA-xxxx',
  packageName,
  severity,
  title: 'A problem',
  version,
});

const failed: StoredAdvisoryCheck = {
  checkedAt,
  failure: 'UpstreamStatus',
  findings: null,
  outcome: 'Failed',
  upstreamStatus: 503,
};

const checked = (...findings: AdvisoryFinding[]): StoredAdvisoryCheck => ({
  checkedAt,
  failure: null,
  findings,
  outcome: 'Checked',
  upstreamStatus: null,
});

const unasked = (outcome: 'NoLockfile' | 'NothingToCheck'): StoredAdvisoryCheck => ({
  checkedAt,
  failure: null,
  findings: null,
  outcome,
  upstreamStatus: null,
});

const refusal = (check: StoredAdvisoryCheck, given: AdvisoryConfirmation): PluginAdvisoryConfirmationError => {
  try {
    confirmAdvisoryCheck('acme.demo-sink', check, given);
  } catch (err) {
    if (err instanceof PluginAdvisoryConfirmationError) {
      return err;
    }

    throw err;
  }

  throw new Error('expected the confirmation to be refused');
};

describe('confirmAdvisoryCheck (#1095)', () => {
  const high = checked(finding('a', 'high'));

  it.each<[string, StoredAdvisoryCheck, AdvisoryConfirmation, AdvisoryConfirmationProblem, string[], string[]]>([
    ['a failed check with nothing confirmed', failed, {}, 'skip-required', [], []],
    ['a failed check with the skip refused', failed, { confirmAdvisorySkip: false }, 'skip-required', [], []],
    [
      'a failed check with a skip and a package',
      failed,
      { confirmAdvisorySkip: true, acknowledgeAdvisoryPackages: ['a'] },
      'packages',
      [],
      ['a'],
    ],
    ['a High finding not retyped', high, {}, 'packages', ['a'], []],
    ['another name retyped', high, { acknowledgeAdvisoryPackages: ['b'] }, 'packages', ['a'], ['b']],
    ['a name too many', high, { acknowledgeAdvisoryPackages: ['b', 'a'] }, 'packages', ['a'], ['a', 'b']],
    [
      'a skip for a check that answered',
      high,
      { confirmAdvisorySkip: true, acknowledgeAdvisoryPackages: ['a'] },
      'skip-not-needed',
      ['a'],
      ['a'],
    ],
    ['a skip for a check with no findings', checked(), { confirmAdvisorySkip: true }, 'skip-not-needed', [], []],
    ['a skip with no lockfile', unasked('NoLockfile'), { confirmAdvisorySkip: true }, 'skip-not-needed', [], []],
    [
      'a skip with nothing to check',
      unasked('NothingToCheck'),
      { confirmAdvisorySkip: true },
      'skip-not-needed',
      [],
      [],
    ],
  ])('refuses %s (#1095)', (_case, check, given, problem, expectedPackages, receivedPackages) => {
    const error = refusal(check, given);

    expect(error).toMatchObject({
      name: 'PluginAdvisoryConfirmationError',
      slug: 'acme.demo-sink',
      problem,
      expectedPackages,
      receivedPackages,
    });
  });

  it('records a confirmed skip of a failed check, with its reason (#1095)', () => {
    expect(confirmAdvisoryCheck('acme.demo-sink', failed, { confirmAdvisorySkip: true })).toEqual({
      acknowledgedPackages: [],
      checkedAt: '2026-12-21T10:00:00.000Z',
      failure: 'UpstreamStatus',
      findings: null,
      outcome: 'Failed',
      skipConfirmed: true,
      upstreamStatus: 503,
    });
  });

  it('records the retyped packages and every finding (#1095)', () => {
    const check = checked(
      finding('zeta', 'critical'),
      finding('a', 'high', '1.0.0'),
      finding('a', 'high', '2.0.0'),
      finding('mild', 'moderate'),
    );

    expect(confirmAdvisoryCheck('acme.demo-sink', check, { acknowledgeAdvisoryPackages: ['zeta', 'a'] })).toEqual({
      acknowledgedPackages: ['a', 'zeta'],
      checkedAt: '2026-12-21T10:00:00.000Z',
      failure: null,
      findings: check.findings,
      outcome: 'Checked',
      skipConfirmed: false,
      upstreamStatus: null,
    });
  });

  it.each<[string, StoredAdvisoryCheck, readonly AdvisoryFinding[] | null]>([
    ['only Moderate findings', checked(finding('a', 'moderate')), [finding('a', 'moderate')]],
    ['no findings', checked(), []],
    ['no lockfile', unasked('NoLockfile'), null],
    ['nothing to check', unasked('NothingToCheck'), null],
  ])('asks for no confirmation with %s (#1095)', (_case, check, findings) => {
    const record = confirmAdvisoryCheck('acme.demo-sink', check, { confirmAdvisorySkip: false });

    expect(record).toMatchObject({ acknowledgedPackages: [], findings, skipConfirmed: false });
  });
});
