import { ManifestErrorCode, ManifestWarningCode } from '../errors.js';
import { issuesRaisedBy, manifestIssueCases, manifestWarningCases, warningsRaisedBy } from './manifest-issue-cases.js';

const named = <T extends { readonly code: string; readonly label?: string }>(rows: readonly T[]): [string, T][] =>
  rows.map((row) => [row.label === undefined ? row.code : `${row.code} (${row.label})`, row]);

describe('the params of each manifest issue and warning (#1173)', () => {
  it('has a row for every error code and every warning code', () => {
    expect(new Set(manifestIssueCases().map(({ code }) => code))).toEqual(new Set(Object.values(ManifestErrorCode)));
    expect(new Set(manifestWarningCases().map(({ code }) => code))).toEqual(
      new Set(Object.values(ManifestWarningCode)),
    );
  });

  it.each(named(manifestIssueCases()))('%s', (_name, row) => {
    expect(issuesRaisedBy(row).map(({ params }) => params)).toEqual([row.params]);
  });

  it.each(named(manifestWarningCases()))('%s', (_name, row) => {
    expect(warningsRaisedBy(row).map(({ params }) => params)).toEqual([row.params]);
  });
});
