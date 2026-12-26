import { QuotaPeriod } from '@bge/database';
import { periodOf } from './quota-resource-traits';

/** The period shown for a stored quota, which must be the one it is enforced over (#1934). */
describe('periodOf', () => {
  it.each([
    ['a rolling quota keeps its own', 'household_invite_count', QuotaPeriod.Week, QuotaPeriod.Week],
    ["a rolling quota with none takes its resource's default", 'event_invite_count', null, QuotaPeriod.Day],
    ['a total has none', 'storage_bytes', null, null],
    ['a total ignores one written outside the API', 'storage_bytes', QuotaPeriod.Week, null],
    ['a resource this version does not know keeps what its row says', 'retired_count', null, null],
    ['the same, with a period', 'retired_count', QuotaPeriod.Week, QuotaPeriod.Week],
  ])('%s', (_name, resource, stored, expected) => {
    expect(periodOf(resource, stored)).toBe(expected);
  });
});
