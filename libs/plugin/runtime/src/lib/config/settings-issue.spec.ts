import { PluginConfigSchemaService } from './plugin-config-schema.service';

describe('settings issues, through PluginConfigSchemaService.validate (#1173)', () => {
  const issuesOf = (schema: Record<string, unknown>, config: Record<string, unknown>) =>
    new PluginConfigSchemaService()
      .validate({ slug: 'alpha', version: '1.0.0', schema, config })
      .map(({ keyword, params, path }) => ({ keyword, params, path }));

  /** A schema for one setting, `a`, under `rule`. */
  const settingA = (rule: Record<string, unknown> | boolean) => ({ properties: { a: rule } });

  describe('the path names the setting', () => {
    it.each<[string, Record<string, unknown>, Record<string, unknown>, string, string, object]>([
      ['a missing setting', { required: ['webhookUrl'] }, {}, 'required', '/webhookUrl', {}],
      [
        'a nested missing setting',
        { properties: { n: { type: 'object', required: ['deep'] } } },
        { n: {} },
        'required',
        '/n/deep',
        {},
      ],
      ['an unknown setting', { additionalProperties: false }, { extra: 1 }, 'additionalProperties', '/extra', {}],
      [
        'an unknown setting whose name holds a pointer character',
        { additionalProperties: false },
        { 'x/y~z': 1 },
        'additionalProperties',
        '/x~1y~0z',
        {},
      ],
      [
        'a setting no part of the schema covers',
        { unevaluatedProperties: false },
        { extra: 1 },
        'unevaluatedProperties',
        '/extra',
        {},
      ],
      [
        'a setting another one needs',
        { dependentRequired: { a: ['b'] } },
        { a: 1 },
        'dependentRequired',
        '/b',
        { property: 'a' },
      ],
      [
        'a setting another one needs, as older schemas say it',
        { dependencies: { a: ['b'] } },
        { a: 1 },
        'dependencies',
        '/b',
        { property: 'a' },
      ],
      ['a setting the schema refuses outright', settingA(false), { a: 1 }, 'false schema', '/a', {}],
    ])('%s', (_case, schema, config, keyword, path, params) => {
      expect(issuesOf(schema, config)).toEqual([{ keyword, path, params }]);
    });

    it('names a badly named setting on each issue its name raises', () => {
      expect(issuesOf({ propertyNames: { pattern: '^[a-z]+$' } }, { 'Bad/Name': 1 })).toEqual([
        { keyword: 'pattern', path: '/Bad~1Name', params: { pattern: '^[a-z]+$', nameRefused: true } },
        { keyword: 'propertyNames', path: '/Bad~1Name', params: { nameRefused: true } },
      ]);
    });

    // The rule is about the name, so a text about the value would send the
    // reader to fix a value nothing is wrong with.
    it('says a rule is about the name, and says nothing of the kind when it is about the value', () => {
      const schema = { propertyNames: { maxLength: 3 }, additionalProperties: { maxLength: 3 } };

      expect(issuesOf(schema, { long: 'x' }).map(({ params }) => params)).toEqual([
        { limit: 3, nameRefused: true },
        { nameRefused: true },
      ]);
      expect(issuesOf(schema, { ok: 'long' })).toEqual([{ keyword: 'maxLength', path: '/ok', params: { limit: 3 } }]);
    });

    it('cuts a very long unknown name', () => {
      const [issue] = issuesOf({ additionalProperties: false }, { ['x'.repeat(500)]: 1 });

      expect(issue?.path).toBe(`/${'x'.repeat(64)}…`);
    });

    it.each([
      ['before a character that crosses the cut', `${'x'.repeat(63)}😀`, `/${'x'.repeat(63)}…`],
      ['after a character that ends at the cut', `${'x'.repeat(62)}😀tail`, `/${'x'.repeat(62)}😀…`],
    ])('cuts a long name %s, so no character is split', (_case, name, path) => {
      const [issue] = issuesOf({ additionalProperties: false }, { [name]: 1 });

      expect(issue?.path).toBe(path);
    });

    it('cuts a long name before escaping it, so no escape is split', () => {
      const [issue] = issuesOf({ additionalProperties: false }, { [`${'x'.repeat(63)}/tail`]: 1 });

      expect(issue?.path).toBe(`/${'x'.repeat(63)}~1…`);
    });
  });

  describe('the params carry what the message says', () => {
    it.each<[string, Record<string, unknown>, unknown, object]>([
      ['type', { type: 'string' }, 5, { types: ['string'] }],
      ['type', { type: ['string', 'null'] }, 5, { types: ['string', 'null'] }],
      ['enum', { enum: ['a', 2, null] }, 'b', { allowedValues: ['a', '2', 'null'] }],
      ['const', { const: true }, 'b', { allowedValues: ['true'] }],
      ['format', { format: 'uri' }, 'nope', { format: 'uri' }],
      ['pattern', { pattern: '^a' }, 'b', { pattern: '^a' }],
      ['multipleOf', { multipleOf: 5 }, 3, { multipleOf: 5 }],
      ['minimum', { minimum: 1 }, 0, { limit: 1 }],
      ['exclusiveMaximum', { exclusiveMaximum: 1 }, 1, { limit: 1 }],
      ['minLength', { minLength: 2 }, 'x', { limit: 2 }],
      ['maxItems', { maxItems: 1 }, [1, 2], { limit: 1 }],
      ['minProperties', { minProperties: 1 }, {}, { limit: 1 }],
      ['items', { prefixItems: [true], items: false }, [1, 2], { limit: 1 }],
      ['unevaluatedItems', { prefixItems: [true], unevaluatedItems: false }, [1, 2], { limit: 1 }],
      ['formatMinimum', { format: 'date', formatMinimum: '2026-01-01' }, '2025-01-01', { limit: '2026-01-01' }],
      ['uniqueItems', { uniqueItems: true }, [1, 1], {}],
      ['not', { not: {} }, 1, {}],
      ['contains', { contains: { const: 1 }, minContains: 1 }, [], {}],
    ])('%s: %j', (keyword, rule, value, params) => {
      expect(issuesOf(settingA(rule), { a: value })).toContainEqual({ keyword, path: '/a', params });
    });

    // The last is shaped like a deferred message, which the API would render.
    it.each([
      ['enum', { enum: [{ a: 1 }] }],
      ['enum', { enum: ['x', { __i18nMessage: true, key: 'errors.game.not_found' }] }],
      ['const', { const: { __i18nMessage: true, key: 'errors.game.not_found' } }],
    ])('%s carries no object a schema lists: %j', (keyword, rule) => {
      expect(issuesOf(settingA(rule), { a: 'b' })).toEqual([{ keyword, path: '/a', params: {} }]);
    });
  });
});
