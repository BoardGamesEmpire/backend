import type { I18nPath } from '@bge/i18n';
import type { PluginConfigIssue, PluginSecretIssueKeyword } from '@bge/plugin';
import { PLUGIN_SECRET_ISSUE_KEYWORDS } from '@bge/plugin';
import type { DiagnosticParams } from '@boardgamesempire/plugin-manifest';
import type { DiagnosticCopy, Translated } from './value-copy';
import { allowedValuesCopy, diagnosticMessage, typeCopy } from './value-copy';

/** One text per way a plugin secret is refused, so a keyword added without text fails the type check (#1173). */
const SECRET_COPY: Readonly<Record<PluginSecretIssueKeyword, I18nPath>> = {
  'secret-empty': 'errors.plugin_secret.empty',
  'secret-not-string': 'errors.plugin_secret.not_string',
  'secret-required': 'errors.plugin_secret.required',
  'secret-required-clear': 'errors.plugin_secret.required_clear',
  'secret-too-long': 'errors.plugin_secret.too_long',
  'secret-undeclared': 'errors.plugin_secret.undeclared',
};

const typesCopy = ({ types }: DiagnosticParams): I18nPath => typeCopy(Array.isArray(types) ? types : []);

const formatCopy = ({ format }: DiagnosticParams): I18nPath => {
  switch (format) {
    case 'email':
    case 'idn-email':
      return 'errors.invalid_value.format_email';
    // Also `urn:` and `mailto:`, so not always a web address.
    case 'iri':
    case 'uri':
      return 'errors.invalid_value.format_uri';
    case 'url':
      return 'errors.invalid_value.format_url';
    case 'date':
      return 'errors.invalid_value.format_date';
    case 'date-time':
      return 'errors.invalid_value.format_date_time';
    default:
      return 'errors.invalid_value.format';
  }
};

/** An example of a web address would mislead in a field that takes a host name alone (#1293). */
const outboundHostCopy = ({ format }: DiagnosticParams): I18nPath =>
  format === 'hostname' ? 'errors.invalid_value.format' : 'errors.invalid_value.outbound_host';

/** Text no shorter than one character has one way to be too short, as a plugin manifest's own values do. */
const minLengthCopy = ({ limit }: DiagnosticParams): I18nPath =>
  limit === 1 ? 'errors.invalid_value.empty' : 'errors.invalid_value.too_short';

const itemsCopy = ({ limit }: DiagnosticParams): I18nPath =>
  limit === undefined ? 'errors.invalid_value.other' : 'errors.invalid_value.too_many_items';

/**
 * The JSON Schema keywords with a text of their own (#1173), and the server's
 * own `uncheckable`, `more-issues` and `outbound-host`. The keywords belong to the validator,
 * not to a type this repo owns, so any keyword missing here (`not`, `oneOf`,
 * `contains`) gets the general text instead of failing.
 *
 * `additionalProperties`, `false schema` and `unevaluatedProperties` don't say
 * the setting is unknown: one branch of a union can refuse a setting that
 * another has, and `false` can refuse a list item or the whole document.
 */
const KEYWORD_COPY: ReadonlyMap<string, DiagnosticCopy> = new Map<string, DiagnosticCopy>([
  ['additionalProperties', 'errors.invalid_value.not_accepted'],
  ['const', allowedValuesCopy],
  ['dependencies', 'errors.invalid_value.dependent_required'],
  ['dependentRequired', 'errors.invalid_value.dependent_required'],
  ['enum', allowedValuesCopy],
  ['exclusiveMaximum', 'errors.invalid_value.exclusive_maximum'],
  ['exclusiveMinimum', 'errors.invalid_value.exclusive_minimum'],
  ['false schema', 'errors.invalid_value.not_accepted'],
  ['format', formatCopy],
  ['formatExclusiveMaximum', 'errors.invalid_value.exclusive_latest'],
  ['formatExclusiveMinimum', 'errors.invalid_value.exclusive_earliest'],
  ['formatMaximum', 'errors.invalid_value.latest'],
  ['formatMinimum', 'errors.invalid_value.earliest'],
  ['items', itemsCopy],
  ['maxItems', 'errors.invalid_value.too_many_items'],
  ['maxLength', 'errors.invalid_value.too_long'],
  ['maxProperties', 'errors.invalid_value.too_many_fields'],
  ['maximum', 'errors.invalid_value.maximum'],
  ['minItems', 'errors.invalid_value.too_few_items'],
  ['minLength', minLengthCopy],
  ['minProperties', 'errors.invalid_value.too_few_fields'],
  ['minimum', 'errors.invalid_value.minimum'],
  ['more-issues', 'errors.invalid_value.more_issues'],
  ['multipleOf', 'errors.invalid_value.multiple_of'],
  ['outbound-host', outboundHostCopy],
  ['pattern', 'errors.invalid_value.format'],
  ['required', 'errors.invalid_value.required'],
  ['type', typesCopy],
  ['uncheckable', 'errors.invalid_value.uncheckable'],
  ['unevaluatedItems', itemsCopy],
  ['unevaluatedProperties', 'errors.invalid_value.not_accepted'],
  ['uniqueItems', 'errors.invalid_value.duplicate_items'],
]);

const copyOf = ({ keyword, params }: PluginConfigIssue): DiagnosticCopy => {
  // The keyword's own text is about a value, and here nothing is wrong with it.
  if (params['nameRefused'] === true) {
    return 'errors.invalid_value.name_not_accepted';
  }

  const secretKeyword = PLUGIN_SECRET_ISSUE_KEYWORDS.find((known) => known === keyword);

  return secretKeyword === undefined
    ? (KEYWORD_COPY.get(keyword) ?? 'errors.invalid_value.other')
    : SECRET_COPY[secretKeyword];
};

/** Settings and secret issues as a response carries them: every field as it is, with the text left for the edge to render (#1173). */
export const presentSettingsIssues = (issues: readonly PluginConfigIssue[]): Translated<PluginConfigIssue>[] =>
  issues.map((issue) => ({ ...issue, message: diagnosticMessage(copyOf(issue), issue.params) }));
