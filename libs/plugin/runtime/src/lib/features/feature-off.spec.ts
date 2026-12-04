import { isFeatureOff } from './feature-off';

describe('isFeatureOff (#67)', () => {
  it('counts a feature whose consent decision was refused as off', () => {
    expect(isFeatureOff({ reason: 'denied' })).toBe(true);
  });

  // A feature waiting on a permission is off as surely as a refused one: it
  // does nothing until someone decides (#67).
  it('counts a feature whose consent decision is not yet made as off', () => {
    expect(isFeatureOff({ reason: 'pending' })).toBe(true);
  });

  it('counts an active feature as on', () => {
    expect(isFeatureOff({ reason: null })).toBe(false);
  });
});
