import type { PluginConfigIssue } from '@bge/plugin';
import { PLUGIN_SECRET_ISSUE_KEYWORDS } from '@bge/plugin';
import type { DiagnosticParams } from '@boardgamesempire/plugin-manifest';
import { presentSettingsIssues } from './settings-issue.presentation';

const issue = (keyword: string, params: DiagnosticParams = {}): PluginConfigIssue => ({
  keyword,
  params,
  path: '/a',
  message: 'English',
});

const keyOf = (keyword: string, params?: DiagnosticParams) =>
  presentSettingsIssues([issue(keyword, params)])[0]?.message.key;

describe('presentSettingsIssues (#1173)', () => {
  it('swaps the message for a marker and leaves every other field as it was', () => {
    expect(presentSettingsIssues([issue('maximum', { limit: 5 })])).toEqual([
      {
        keyword: 'maximum',
        path: '/a',
        params: { limit: 5 },
        message: expect.objectContaining({ key: 'errors.invalid_value.maximum', args: { limit: 5 } }),
      },
    ]);
  });

  it.each<[string, DiagnosticParams, string]>([
    ['additionalProperties', {}, 'not_accepted'],
    ['const', { allowedValues: ['true'] }, 'not_allowed'],
    ['const', { allowedValues: [''] }, 'other'],
    ['const', {}, 'other'],
    ['dependencies', { property: 'a' }, 'dependent_required'],
    ['dependentRequired', { property: 'a' }, 'dependent_required'],
    ['enum', { allowedValues: ['a'] }, 'not_allowed'],
    ['enum', { allowedValues: ['a', ''] }, 'other'],
    ['enum', {}, 'other'],
    ['exclusiveMaximum', { limit: 1 }, 'exclusive_maximum'],
    ['exclusiveMinimum', { limit: 1 }, 'exclusive_minimum'],
    ['false schema', {}, 'not_accepted'],
    ['format', { format: 'date' }, 'format_date'],
    ['format', { format: 'date-time' }, 'format_date_time'],
    ['format', { format: 'email' }, 'format_email'],
    ['format', { format: 'idn-email' }, 'format_email'],
    ['format', { format: 'iri' }, 'format_uri'],
    ['format', { format: 'uri' }, 'format_uri'],
    ['format', { format: 'url' }, 'format_url'],
    ['format', { format: 'uuid' }, 'format'],
    ['formatExclusiveMaximum', { limit: '2026-01-01' }, 'exclusive_latest'],
    ['formatExclusiveMinimum', { limit: '2026-01-01' }, 'exclusive_earliest'],
    ['formatMaximum', { limit: '2026-01-01' }, 'latest'],
    ['formatMinimum', { limit: '2026-01-01' }, 'earliest'],
    ['items', { limit: 1 }, 'too_many_items'],
    ['items', {}, 'other'],
    ['maxItems', { limit: 1 }, 'too_many_items'],
    ['maxLength', { limit: 1 }, 'too_long'],
    ['maxProperties', { limit: 1 }, 'too_many_fields'],
    ['maximum', { limit: 1 }, 'maximum'],
    ['minItems', { limit: 1 }, 'too_few_items'],
    ['minLength', { limit: 1 }, 'empty'],
    ['minLength', { limit: 2 }, 'too_short'],
    ['minProperties', { limit: 1 }, 'too_few_fields'],
    ['minimum', { limit: 1 }, 'minimum'],
    ['more-issues', { limit: 100 }, 'more_issues'],
    ['multipleOf', { multipleOf: 5 }, 'multiple_of'],
    ['outbound-host', { format: 'uri' }, 'outbound_host'],
    ['outbound-host', { format: 'hostname' }, 'format'],
    ['pattern', { pattern: '^a' }, 'format'],
    ['required', {}, 'required'],
    ['type', { types: ['string'] }, 'type_text'],
    ['type', { types: ['string', 'null'] }, 'type_other'],
    ['uncheckable', {}, 'uncheckable'],
    ['unevaluatedItems', { limit: 1 }, 'too_many_items'],
    ['unevaluatedProperties', {}, 'not_accepted'],
    ['uniqueItems', {}, 'duplicate_items'],
  ])('%s with %j says %s', (keyword, params, key) => {
    expect(keyOf(keyword, params)).toBe(`errors.invalid_value.${key}`);
  });

  it.each<[string, DiagnosticParams]>([
    ['enum', { allowedValues: ['a'], nameRefused: true }],
    ['maxLength', { limit: 10, nameRefused: true }],
    ['pattern', { pattern: '^a', nameRefused: true }],
    ['propertyNames', { nameRefused: true }],
  ])("%s says the name is refused, not the value, when the rule is about a setting's name", (keyword, params) => {
    expect(keyOf(keyword, params)).toBe('errors.invalid_value.name_not_accepted');
  });

  it.each(['not', 'oneOf', 'contains', 'propertyNames', 'constructor'])(
    'falls back to the general text for %s, which has none of its own',
    (keyword) => {
      expect(keyOf(keyword)).toBe('errors.invalid_value.other');
    },
  );

  it.each([...PLUGIN_SECRET_ISSUE_KEYWORDS])('%s has a text of its own', (keyword) => {
    const key = keyword.replace('secret-', '').replaceAll('-', '_');

    expect(keyOf(keyword, { name: 'apiKey' })).toBe(`errors.plugin_secret.${key}`);
  });
});
