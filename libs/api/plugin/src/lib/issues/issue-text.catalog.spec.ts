import type { I18nMessage, I18nTranslations } from '@bge/i18n';
import { FALLBACK_LOCALE, I18N_CATALOG_DIR, renderMarkerOrKey } from '@bge/i18n';
import type { PluginConfigIssue } from '@bge/plugin';
import { PLUGIN_SECRET_ISSUE_KEYWORDS, PluginConfigSchemaService, pluginSecretIssue } from '@bge/plugin';
import type { DiagnosticParams } from '@boardgamesempire/plugin-manifest';
import {
  issuesRaisedBy,
  ManifestErrorCode,
  manifestIssueCases,
  manifestWarningCases,
  VALUE_PROBLEMS,
  warningsRaisedBy,
} from '@boardgamesempire/plugin-manifest';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { I18nModule, I18nService } from 'nestjs-i18n';
import { presentManifestIssues, presentManifestWarnings } from './manifest-issue.presentation';
import { presentSettingsIssues } from './settings-issue.presentation';

/**
 * Every issue and warning the validators raise, rendered through the catalog
 * the server ships (#1173): each text is found, filled in, and not the
 * validator's own English.
 */
describe('issue texts (real catalog, #1173)', () => {
  let moduleRef: TestingModule;
  let i18n: I18nService<I18nTranslations>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
    }).compile();
    await moduleRef.init();
    i18n = moduleRef.get(I18nService);
  });

  afterAll(() => moduleRef.close());

  const textOf = (message: I18nMessage | undefined): string => {
    if (message === undefined) {
      throw new Error('The case raised no issue');
    }

    return renderMarkerOrKey(message, i18n, FALLBACK_LOCALE);
  };

  const expectText = (message: I18nMessage | undefined, english: string | undefined) => {
    if (message === undefined || english === undefined) {
      throw new Error('The case raised no issue');
    }

    const text = renderMarkerOrKey(message, i18n, FALLBACK_LOCALE);

    expect(text).not.toBe(message.key);
    expect(text).not.toBe(english);
    expect(text).not.toMatch(/[{}]|\[object|undefined/);
  };

  it.each(manifestIssueCases().map((row) => [row.code, row.label ?? '', row] as const))(
    '%s %s',
    (_code, _label, row) => {
      const raised = issuesRaisedBy(row);

      expectText(presentManifestIssues(raised)[0]?.message, raised[0]?.message);
    },
  );

  it.each(manifestWarningCases().map((row) => [row.code, row.label ?? '', row] as const))(
    '%s %s',
    (_code, _label, row) => {
      const raised = warningsRaisedBy(row);

      expectText(presentManifestWarnings(raised)[0]?.message, raised[0]?.message);
    },
  );

  // The plugin manifest's schema has no rule that raises some of these.
  it.each([...VALUE_PROBLEMS])('a schema issue whose problem is %s', (problem) => {
    const params: DiagnosticParams = { problem, limit: 3, expected: 'string', allowedValues: ['a'], names: ['b'] };
    const issue = { code: ManifestErrorCode.SCHEMA_INVALID, params, path: 'a', message: 'English' };

    expectText(presentManifestIssues([issue])[0]?.message, issue.message);
  });

  it.each([...PLUGIN_SECRET_ISSUE_KEYWORDS])('%s', (keyword) => {
    const issue = pluginSecretIssue('acme.demo-sink', 'apiKey', keyword);

    expectText(presentSettingsIssues([issue])[0]?.message, issue.message);
  });

  /** The issue `keyword` raises for `value` under `rule`. */
  const raise = (keyword: string, rule: Record<string, unknown>, value: unknown): PluginConfigIssue | undefined =>
    new PluginConfigSchemaService()
      .validate({ slug: 'acme.demo-sink', version: '1.0.0', schema: rule, config: value as Record<string, unknown> })
      .find((issue) => issue.keyword === keyword);

  it.each<[string, Record<string, unknown>, unknown]>([
    ['required', { required: ['a'] }, {}],
    ['dependentRequired', { dependentRequired: { a: ['b'] } }, { a: 1 }],
    ['dependencies', { dependencies: { a: ['b'] } }, { a: 1 }],
    ['additionalProperties', { additionalProperties: false }, { a: 1 }],
    ['unevaluatedProperties', { unevaluatedProperties: false }, { a: 1 }],
    ['propertyNames', { propertyNames: { maxLength: 1 } }, { ab: 1 }],
    ['maxLength', { propertyNames: { maxLength: 1 } }, { ab: 1 }],
    ['false schema', { properties: { a: false } }, { a: 1 }],
    ['type', { type: 'string' }, 1],
    ['type', { type: 'number' }, 'x'],
    ['type', { type: 'integer' }, 'x'],
    ['type', { type: 'boolean' }, 'x'],
    ['type', { type: 'array' }, 'x'],
    ['type', { type: 'object' }, 'x'],
    ['type', { type: ['string', 'null'] }, 1],
    ['enum', { enum: ['a', 2, null] }, 'x'],
    ['enum', { enum: [{ a: 1 }] }, 'x'],
    ['enum', { enum: ['a', ''] }, 'x'],
    ['const', { const: 'a' }, 'x'],
    ['const', { const: '' }, 'x'],
    ['const', { const: { __i18nMessage: true, key: 'errors.game.not_found' } }, 'x'],
    ['format', { format: 'email' }, 'x'],
    ['format', { format: 'uri' }, 'x'],
    ['format', { format: 'url' }, 'x'],
    ['format', { format: 'date' }, 'x'],
    ['format', { format: 'date-time' }, 'x'],
    ['format', { format: 'uuid' }, 'x'],
    ['pattern', { pattern: '^a' }, 'x'],
    ['multipleOf', { multipleOf: 5 }, 3],
    ['minimum', { minimum: 1 }, 0],
    ['maximum', { maximum: 1 }, 2],
    ['exclusiveMinimum', { exclusiveMinimum: 1 }, 1],
    ['exclusiveMaximum', { exclusiveMaximum: 1 }, 1],
    ['minLength', { minLength: 1 }, ''],
    ['minLength', { minLength: 2 }, 'x'],
    ['maxLength', { maxLength: 1 }, 'xx'],
    ['minItems', { minItems: 1 }, []],
    ['maxItems', { maxItems: 1 }, [1, 2]],
    ['minProperties', { minProperties: 1 }, {}],
    ['maxProperties', { maxProperties: 1 }, { a: 1, b: 2 }],
    ['uniqueItems', { uniqueItems: true }, [1, 1]],
    ['items', { prefixItems: [true], items: false }, [1, 2]],
    ['unevaluatedItems', { prefixItems: [true], unevaluatedItems: false }, [1, 2]],
    ['formatMinimum', { format: 'date', formatMinimum: '2026-01-01' }, '2025-01-01'],
    ['formatMaximum', { format: 'date', formatMaximum: '2026-01-01' }, '2027-01-01'],
    ['formatExclusiveMinimum', { format: 'date', formatExclusiveMinimum: '2026-01-01' }, '2026-01-01'],
    ['formatExclusiveMaximum', { format: 'date', formatExclusiveMaximum: '2026-01-01' }, '2026-01-01'],
    ['not', { not: {} }, 'x'],
    ['oneOf', { oneOf: [false] }, 'x'],
    ['contains', { contains: false }, [1]],
  ])('%s: %j', (keyword, rule, value) => {
    const issue = raise(keyword, rule, value);

    expectText(issue && presentSettingsIssues([issue])[0]?.message, issue?.message);
  });

  // A text that said the plugin has no such setting would be false here: one
  // shape of the settings has `b`, and the first position of the list is known.
  it.each<[string, Record<string, unknown>, unknown]>([
    [
      'additionalProperties',
      {
        oneOf: [
          { properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false },
          { properties: { b: { type: 'string' } }, required: ['b'], additionalProperties: false },
        ],
      },
      { b: 1 },
    ],
    [
      'unevaluatedProperties',
      { anyOf: [{ properties: { b: { type: 'string' } } }], unevaluatedProperties: false },
      { b: 1 },
    ],
    ['false schema', { prefixItems: [false] }, [1]],
  ])('%s does not say the plugin lacks a setting it has', (keyword, rule, value) => {
    const issue = raise(keyword, rule, value);

    expect(textOf(issue && presentSettingsIssues([issue])[0]?.message)).toBe("The plugin doesn't accept this here.");
  });

  // `uri` also takes `urn:` and `mailto:`, so only `url` may ask for a web address.
  it.each([
    ['uri', 'urn:example:two words', 'This must be a full address, such as https://example.com.'],
    ['url', 'urn:example:one', 'This must be a full web address, such as https://example.com.'],
  ])('a setting whose format is %s', (format, value, text) => {
    const issue = raise('format', { format }, value);

    expect(textOf(issue && presentSettingsIssues([issue])[0]?.message)).toBe(text);
  });

  it('every rule a name breaks says the name is refused', () => {
    const issues = new PluginConfigSchemaService().validate({
      slug: 'acme.demo-sink',
      version: '1.0.0',
      schema: { propertyNames: { maxLength: 10 } },
      config: { averylongsettingname: 'x' },
    });

    expect(presentSettingsIssues(issues).map(({ message, path }) => [path, textOf(message)])).toEqual([
      ['/averylongsettingname', "The plugin doesn't accept this name. Use a different one."],
      ['/averylongsettingname', "The plugin doesn't accept this name. Use a different one."],
    ]);
  });

  it.each<[string, DiagnosticParams]>([
    ['uncheckable', {}],
    ['more-issues', { limit: 100 }],
    ['outbound-host', { format: 'uri' }],
  ])("the server's own %s", (keyword, params) => {
    const issue = { keyword, params, path: '', message: 'English' };

    expectText(presentSettingsIssues([issue])[0]?.message, issue.message);
  });
});
