import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { DiagnosticParams, ValueProblem } from '@boardgamesempire/plugin-manifest';
import { VALUE_PROBLEMS } from '@boardgamesempire/plugin-manifest';

/** A diagnostic with its English `message` swapped for one the edge renders in the reader's language (#1173). */
export type Translated<T extends { readonly message: string }> = Omit<T, 'message'> & { readonly message: I18nMessage };

/** A diagnostic's text: one catalog key, or a choice between several by the values it carries (#1173). */
export type DiagnosticCopy = I18nPath | ((params: DiagnosticParams) => I18nPath);

/** The marker for `copy`, filled from `params`. A list is shown as one line of text. */
export const diagnosticMessage = (copy: DiagnosticCopy, params: DiagnosticParams): I18nMessage => {
  const args = Object.entries(params).map(([name, value]) => [name, isList(value) ? value.join(', ') : value]);

  return t(typeof copy === 'function' ? copy(params) : copy, Object.fromEntries(args));
};

/** `Array.isArray` does not narrow a readonly list. */
const isList = (value: DiagnosticParams[string] | undefined): value is readonly string[] => Array.isArray(value);

/**
 * The type names both validators use: zod's `int` and `record` stand beside
 * JSON Schema's `integer` and `object`.
 */
const TYPE_COPY: ReadonlyMap<string, I18nPath> = new Map<string, I18nPath>([
  ['array', 'errors.invalid_value.type_list'],
  ['boolean', 'errors.invalid_value.type_boolean'],
  ['int', 'errors.invalid_value.type_integer'],
  ['integer', 'errors.invalid_value.type_integer'],
  ['number', 'errors.invalid_value.type_number'],
  ['object', 'errors.invalid_value.type_object'],
  ['record', 'errors.invalid_value.type_object'],
  ['string', 'errors.invalid_value.type_text'],
]);

/** The type a value must have. A type name is an English token, so it never enters the text. */
export const typeCopy = (types: readonly string[]): I18nPath => {
  const [type, ...others] = types;

  if (type === undefined || others.length > 0) {
    return 'errors.invalid_value.type_other';
  }

  return TYPE_COPY.get(type) ?? 'errors.invalid_value.type_other';
};

/**
 * Lists the allowed values, unless the validator left them out because one was
 * not plain text or a number or the list is too long to read, or one is empty
 * text, which a list can't show.
 */
export const allowedValuesCopy = ({ allowedValues }: DiagnosticParams): I18nPath =>
  isList(allowedValues) && !allowedValues.includes('')
    ? 'errors.invalid_value.not_allowed'
    : 'errors.invalid_value.other';

/** One text per problem a manifest value can have, so a problem added without text fails the type check (#1173). */
const VALUE_COPY: Readonly<Record<ValueProblem, DiagnosticCopy>> = {
  empty: 'errors.invalid_value.empty',
  format: 'errors.invalid_value.format',
  not_allowed: allowedValuesCopy,
  other: 'errors.invalid_value.other',
  required: 'errors.invalid_value.required',
  too_few_items: 'errors.invalid_value.too_few_items',
  too_large: 'errors.invalid_value.maximum',
  too_long: 'errors.invalid_value.too_long',
  too_many_items: 'errors.invalid_value.too_many_items',
  too_short: 'errors.invalid_value.too_short',
  too_small: 'errors.invalid_value.minimum',
  type: ({ expected }) => typeCopy(typeof expected === 'string' ? [expected] : []),
  unknown_fields: 'errors.invalid_value.unknown_fields',
};

/** The text for the problem `params` names. */
export const valueProblemCopy = (params: DiagnosticParams): I18nPath => {
  const problem = VALUE_PROBLEMS.find((known) => known === params['problem']) ?? 'other';
  const copy = VALUE_COPY[problem];

  return typeof copy === 'function' ? copy(params) : copy;
};
