import type { z } from 'zod';
import type { DiagnosticParams } from './errors.js';

/** Why one schema issue was raised, in the words both validators share (#1173). */
export const VALUE_PROBLEMS = [
  'required',
  'type',
  'empty',
  'too_short',
  'too_long',
  'too_small',
  'too_large',
  'too_few_items',
  'too_many_items',
  'format',
  'not_allowed',
  'unknown_fields',
  'other',
] as const;
export type ValueProblem = (typeof VALUE_PROBLEMS)[number];

/**
 * The longest list of allowed values a diagnostic repeats, in characters, once
 * it is one line of text (#1173). A longer one, such as every time zone, is no
 * help read out in a sentence, and it is repeated for each value refused.
 */
export const ALLOWED_VALUES_MAX_LENGTH = 500;

/**
 * The values a schema allows, as `params` may carry them (#1173): text,
 * numbers, booleans and `null`, each as text. A plugin's settings schema can
 * list any JSON there, so when even one value is anything else the list is
 * left out, and with it any object the schema put in it. A list longer than
 * {@link ALLOWED_VALUES_MAX_LENGTH} is left out too.
 */
export const allowedValuesParam = (values: readonly unknown[]): { readonly allowedValues?: readonly string[] } => {
  const texts: string[] = [];

  for (const value of values) {
    if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return {};
    }

    texts.push(String(value));
  }

  return texts.join(', ').length > ALLOWED_VALUES_MAX_LENGTH ? {} : { allowedValues: texts };
};

/**
 * Whether `input` holds nothing at `path`. Zod reports a field left out by
 * whatever its schema checks first, so a missing `category` arrives as a
 * value outside the enum and a missing `displayName` as a failed union. Only
 * the input tells those apart from a wrong value.
 */
const isMissing = (input: unknown, path: readonly PropertyKey[]): boolean => {
  let value = input;

  for (const segment of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, segment)) {
      return true;
    }

    value = Reflect.get(value, segment);
  }

  return value === undefined;
};

/** `params` for a schema issue: `problem` always, beside whatever values its text needs (#1173). */
export type SchemaIssueParams = DiagnosticParams & { readonly problem: ValueProblem };

/** Which problem a value past a bound has, by what zod says the bound counts. */
const boundProblemOf = (code: 'too_big' | 'too_small', origin: string): ValueProblem => {
  const tooSmall = code === 'too_small';

  switch (origin) {
    case 'string':
      return tooSmall ? 'too_short' : 'too_long';
    case 'array':
    case 'set':
      return tooSmall ? 'too_few_items' : 'too_many_items';
    case 'bigint':
    case 'int':
    case 'number':
      return tooSmall ? 'too_small' : 'too_large';
    default:
      return 'other';
  }
};

const boundParams = (code: 'too_big' | 'too_small', origin: string, bound: number | bigint): SchemaIssueParams => {
  const problem = boundProblemOf(code, origin);
  // A bigint has no JSON form, so it travels as text.
  const limit = typeof bound === 'bigint' ? bound.toString() : bound;

  // Text whose shortest length is one has one way to be too short.
  return { problem: problem === 'too_short' && limit === 1 ? 'empty' : problem, limit };
};

/**
 * The `params` of a `SCHEMA_INVALID` issue (#1173): `problem` always, and the
 * values that problem's text needs. `input` is the document the schema read,
 * to tell a field left out from one holding a wrong value.
 */
export const schemaIssueParams = (issue: z.core.$ZodIssue, input: unknown): SchemaIssueParams => {
  if (isMissing(input, issue.path)) {
    return { problem: 'required' };
  }

  switch (issue.code) {
    case 'invalid_type':
      return { problem: 'type', expected: issue.expected };
    case 'too_small':
      return boundParams(issue.code, issue.origin, issue.minimum);
    case 'too_big':
      return boundParams(issue.code, issue.origin, issue.maximum);
    case 'invalid_format':
      return { problem: 'format' };
    case 'invalid_value':
      return { problem: 'not_allowed', ...allowedValuesParam(issue.values) };
    case 'unrecognized_keys':
      return { problem: 'unknown_fields', names: issue.keys };
    default:
      return { problem: 'other' };
  }
};
