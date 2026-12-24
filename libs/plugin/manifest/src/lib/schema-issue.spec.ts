import { z } from 'zod';
import { pluginManifestSchema } from './manifest.schema.js';
import { ALLOWED_VALUES_MAX_LENGTH, allowedValuesParam, schemaIssueParams } from './schema-issue.js';
import { buildPluginManifest } from './testing/manifest-fixture.js';

/** The `params` of every issue `schema` raises for `input`. */
const paramsOf = (schema: z.ZodType, input: unknown) => {
  const parsed = schema.safeParse(input);

  return parsed.success ? [] : parsed.error.issues.map((issue) => schemaIssueParams(issue, input));
};

const field = (schema: z.ZodType) => z.object({ a: schema });

describe('schemaIssueParams (#1173)', () => {
  it.each([
    ['a missing value', field(z.string()), {}, { problem: 'required' }],
    ['a value of the wrong type', field(z.string()), { a: 5 }, { problem: 'type', expected: 'string' }],
    ['null where text belongs', field(z.string()), { a: null }, { problem: 'type', expected: 'string' }],
    ['a fraction where a whole number belongs', field(z.int()), { a: 1.5 }, { problem: 'type', expected: 'int' }],
    ['empty text', field(z.string().min(1)), { a: '' }, { problem: 'empty', limit: 1 }],
    ['short text', field(z.string().min(3)), { a: 'x' }, { problem: 'too_short', limit: 3 }],
    ['long text', field(z.string().max(3)), { a: 'long' }, { problem: 'too_long', limit: 3 }],
    ['a small number', field(z.number().min(1)), { a: 0 }, { problem: 'too_small', limit: 1 }],
    ['a large number', field(z.number().max(1)), { a: 2 }, { problem: 'too_large', limit: 1 }],
    ['a large bigint', field(z.bigint().max(1n)), { a: 2n }, { problem: 'too_large', limit: '1' }],
    ['a short list', field(z.array(z.string()).min(1)), { a: [] }, { problem: 'too_few_items', limit: 1 }],
    ['a long list', field(z.array(z.string()).max(1)), { a: ['x', 'y'] }, { problem: 'too_many_items', limit: 1 }],
    ['text of the wrong form', field(z.string().regex(/^a/)), { a: 'b' }, { problem: 'format' }],
    [
      'a value outside an enum',
      field(z.enum(['x', 'y'])),
      { a: 'z' },
      { problem: 'not_allowed', allowedValues: ['x', 'y'] },
    ],
    ['fields the schema has not', z.strictObject({}), { a: 1, b: 2 }, { problem: 'unknown_fields', names: ['a', 'b'] }],
    ['no match in a union', field(z.union([z.string(), z.number()])), { a: true }, { problem: 'other' }],
  ])('%s', (_case, schema, input, params) => {
    expect(paramsOf(schema, input)).toEqual([params]);
  });

  // Zod reports the first two as a value outside the enum and a failed union.
  it.each(['category', 'displayName', 'slug'])('reads a missing %s as required, whatever code zod gives it', (name) => {
    const input = Object.fromEntries(Object.entries(buildPluginManifest()).filter(([key]) => key !== name));

    expect(paramsOf(pluginManifestSchema, input)).toEqual([{ problem: 'required' }]);
  });

  it('finds a missing value inside a list', () => {
    expect(paramsOf(z.object({ list: z.array(field(z.string())) }), { list: [{ a: 'x' }, {}] })).toEqual([
      { problem: 'required' },
    ]);
  });

  it('does not take an inherited member for a value', () => {
    expect(paramsOf(z.object({ toString: z.string() }), {})).toEqual([{ problem: 'required' }]);
  });
});

describe('allowedValuesParam (#1173)', () => {
  it('gives text, numbers, booleans and null as text', () => {
    expect(allowedValuesParam(['a', 2, false, null])).toEqual({ allowedValues: ['a', '2', 'false', 'null'] });
  });

  it.each([[{ a: 1 }], [['x']], [undefined], [1n], [Symbol('s')]])('leaves the list out when it holds %p', (value) => {
    expect(allowedValuesParam(['a', value])).toEqual({});
  });

  // A settings issue repeats the list for each value it refuses.
  it('leaves out a list too long to read', () => {
    const short = ['x'.repeat(ALLOWED_VALUES_MAX_LENGTH - 3), 'y'];

    expect(allowedValuesParam(short)).toEqual({ allowedValues: short });
    expect(allowedValuesParam([...short, 'z'])).toEqual({});
    expect(allowedValuesParam(Intl.supportedValuesOf('timeZone'))).toEqual({});
  });
});
