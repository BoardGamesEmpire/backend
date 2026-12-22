import { quoteUntrustedText } from '../untrusted-text.js';
import { advisoryFindingSchema } from './advisory.types.js';
import { ADVISORY_COMPARISONS_MAX, matchAdvisories, packagesToReenter } from './match-advisories.js';

const URL_ = 'https://github.com/advisories/GHSA-x';

const advisory = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  url: URL_,
  title: 'T',
  severity: 'high',
  vulnerable_versions: '<9.0.0',
  ...overrides,
});

const answer = (range: string, severity = 'high') => ({
  lodash: [advisory({ vulnerable_versions: range, severity })],
});

const locked = (version: string) => new Map([['lodash', [version]]]);

const findingsOf = (packages: Map<string, readonly string[]>, value: unknown) => {
  const result = matchAdvisories(packages, value);
  if (result.kind !== 'matched') {
    throw new Error(`expected a readable answer, got: ${result.detail}`);
  }

  return result.findings;
};

describe('matchAdvisories (#1095)', () => {
  it('finds only the versions in range (#1095)', () => {
    const both = new Map([['lodash', ['4.17.15', '4.17.21']]]);

    expect(matchAdvisories(both, answer('<4.17.21'))).toEqual({
      kind: 'matched',
      findings: [{ packageName: 'lodash', version: '4.17.15', severity: 'high', title: 'T', advisoryUrl: URL_ }],
    });
  });

  it('finds a prerelease inside the range (#1095)', () => {
    expect(matchAdvisories(locked('2.0.0-beta.1'), answer('<2.0.0'))).toMatchObject({
      findings: [{ version: '2.0.0-beta.1' }],
    });
  });

  it('matches a range of alternatives with spaced operators (#1095)', () => {
    const range = '< 1.0.0 || >= 2.0.0 < 2.1.0';

    expect(findingsOf(locked('2.0.5'), answer(range))).toHaveLength(1);
    expect(findingsOf(locked('1.5.0'), answer(range))).toHaveLength(0);
  });

  // A blank range is semver's own spelling of `*`. Read so, it can only show a
  // finding too many; as malformed, it would fail the check and hide the rest.
  it.each(['', ' ', '*'])('matches every version with the range %j (#1095)', (range) => {
    expect(findingsOf(locked('1.5.0'), answer(range))).toHaveLength(1);
  });

  it.each([
    [answer('not a range')],
    // semver's loose mode would drop the part it cannot read and match the rest.
    [answer('<1.0.0 || nonsense')],
    [answer('>=1.0.0 <abc')],
    [answer('<9', 'severe')],
    [{ lodash: [advisory({ title: undefined })] }],
    [{ lodash: advisory() }],
    [[]],
    [null],
    ['<html>'],
  ])('an answer it cannot read is malformed, never empty: %j (#1095)', (value) => {
    expect(matchAdvisories(locked('1.0.0'), value).kind).toBe('malformed');
  });

  describe('the limit on comparisons (#1095)', () => {
    const versions = (count: number) => Array.from({ length: count }, (_, patch) => `1.0.${patch}`);
    const advisories = (count: number, range: string) =>
      Array.from({ length: count }, () => advisory({ vulnerable_versions: range }));

    it.each([
      ['matching', '<9.0.0'],
      ['not matching', '<0.0.1'],
    ])('calls an answer needing more comparisons malformed, the versions %s (#1095)', (_label, range) => {
      const packages = new Map([['lodash', versions(ADVISORY_COMPARISONS_MAX + 1)]]);

      expect(matchAdvisories(packages, { lodash: advisories(1, range) })).toEqual({
        kind: 'malformed',
        detail: expect.stringContaining(String(ADVISORY_COMPARISONS_MAX)),
      });
    });

    it('adds up the comparisons of every advisory and package (#1095)', () => {
      const half = versions(ADVISORY_COMPARISONS_MAX / 4);
      const packages = new Map([
        ['a', half],
        ['b', half],
      ]);
      const value = { a: advisories(2, '<0.0.1'), b: advisories(2, '<0.0.1') };

      expect(matchAdvisories(packages, value).kind).toBe('matched');
      expect(matchAdvisories(packages, { ...value, b: advisories(3, '<0.0.1') }).kind).toBe('malformed');
    });

    it('matches a set exactly at the limit, and keeps every finding (#1095)', () => {
      const packages = new Map([['lodash', versions(ADVISORY_COMPARISONS_MAX)]]);

      expect(findingsOf(packages, { lodash: advisories(1, '<9.0.0') })).toHaveLength(ADVISORY_COMPARISONS_MAX);
    });
  });

  it('names the range it cannot read, quoted and cut, and no package (#1095)', () => {
    const range = `not\na range ${'x'.repeat(500)}`;

    const result = matchAdvisories(locked('1.0.0'), answer(range));

    expect(result).toEqual({ kind: 'malformed', detail: expect.stringContaining(quoteUntrustedText(range)) });
    expect(JSON.stringify(result).length).toBeLessThan(350);
    expect(JSON.stringify(result)).not.toContain('lodash');
  });

  it('finds nothing in an empty answer (#1095)', () => {
    expect(matchAdvisories(locked('1.0.0'), {})).toEqual({ kind: 'matched', findings: [] });
  });

  it('ignores a package nobody asked about, object member names included (#1095)', () => {
    const value = { other: [advisory()], constructor: [advisory()] };

    expect(findingsOf(locked('1.0.0'), value)).toEqual([]);
  });

  it('finds an advisory for a package named like an object member (#1095)', () => {
    const packages = new Map([['constructor', ['1.0.0']]]);

    expect(findingsOf(packages, { constructor: [advisory()] })).toHaveLength(1);
  });

  it('sorts by severity, then name, then version (#1095)', () => {
    const packages = new Map([
      ['b', ['1.0.0']],
      ['a', ['10.0.0', '2.0.0']],
      ['c', ['1.0.0']],
    ]);
    const range = '<99.0.0';
    const value = {
      b: [advisory({ severity: 'high', vulnerable_versions: range })],
      a: [advisory({ severity: 'high', vulnerable_versions: range })],
      c: [advisory({ severity: 'critical', vulnerable_versions: range })],
    };

    expect(findingsOf(packages, value).map(({ packageName, version }) => `${packageName}@${version}`)).toEqual([
      'c@1.0.0',
      'a@2.0.0',
      'a@10.0.0',
      'b@1.0.0',
    ]);
  });

  it('cuts a title to 300 characters, with control characters replaced by spaces (#1095)', () => {
    const title = `a\nb\u001bc\u0000d\ud800e${'x'.repeat(400)}`;
    const [finding] = findingsOf(locked('1.0.0'), { lodash: [advisory({ title })] });

    expect(finding.title).toBe(`a b c d e${'x'.repeat(291)}`);
  });

  it('does not cut a character in half, which the database would refuse to store (#1095)', () => {
    const title = `${'x'.repeat(299)}\u{1F600}tail`;
    const [finding] = findingsOf(locked('1.0.0'), { lodash: [advisory({ title })] });

    expect(finding.title).toBe(`${'x'.repeat(299)}\u{1F600}`);
  });

  it.each(['not a url', 'http://example.com/a', 'javascript:alert(1)', 'https://user:pass@example.com/a'])(
    'an advisory link of %j makes the answer malformed (#1095)',
    (url) => {
      expect(matchAdvisories(locked('1.0.0'), { lodash: [advisory({ url })] }).kind).toBe('malformed');
    },
  );

  it('gives findings the stored schema accepts (#1095)', () => {
    const [finding] = findingsOf(locked('1.0.0'), answer('<9'));

    expect(advisoryFindingSchema.parse(finding)).toEqual(finding);
  });
});

describe('packagesToReenter (#1095)', () => {
  const finding = (packageName: string, severity: string) =>
    advisoryFindingSchema.parse({ packageName, severity, version: '1.0.0', title: 'T', advisoryUrl: URL_ });

  it('names each package with a High or Critical finding once, sorted (#1095)', () => {
    const findings = [
      finding('b', 'high'),
      finding('a', 'critical'),
      finding('a', 'critical'),
      finding('c', 'moderate'),
    ];

    expect(packagesToReenter(findings)).toEqual(['a', 'b']);
  });

  it('names nothing for lower severities (#1095)', () => {
    expect(packagesToReenter([finding('a', 'low'), finding('b', 'info')])).toEqual([]);
  });
});
