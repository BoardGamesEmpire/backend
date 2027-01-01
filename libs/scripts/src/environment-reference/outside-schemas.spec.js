'use strict';
const { GROUPS, OUTSIDE_SCHEMAS } = require('./outside-schemas');
const { buildReference } = require('./reference');

const built = () => buildReference({ groups: GROUPS, sources: [], outside: OUTSIDE_SCHEMAS });

describe('the variables no schema declares', () => {
  it('passes its own checks: every entry has a known group, a description and a secret answer (#2092)', () => {
    expect(built().problems).toEqual([]);
  });

  it('leaves the development tools out of the list (#2092)', () => {
    const listed = built().reference.variables.map((v) => v.name);

    expect(listed).not.toContain('CHECKPOINT_DISABLE');
    expect(listed).not.toContain('SHADOW_DATABASE_URL');
  });

  it('declares each name once (#2092)', () => {
    const declared = OUTSIDE_SCHEMAS.map((entry) => entry.name);

    expect(new Set(declared).size).toBe(declared.length);
  });

  // A field this misspells or leaves out would be dropped from the list unseen.
  it.each(OUTSIDE_SCHEMAS.map((entry) => [entry.name, entry]))('%s is a whole entry (#2092)', (_, entry) => {
    const optional = ['developmentDefault', 'developmentOnly', 'secret'];

    expect(
      Object.keys(entry)
        .filter((field) => !optional.includes(field))
        .sort(),
    ).toEqual([
      'allowed',
      'default',
      'description',
      'group',
      'limits',
      'name',
      'readBy',
      'requiredInProduction',
      'type',
    ]);
    expect(['string', 'number', 'boolean']).toContain(entry.type);
    expect(entry.readBy.length).toBeGreaterThan(0);
    expect([entry.default, ...entry.limits, ...entry.allowed].filter((value) => value === '')).toEqual([]);
  });
});
