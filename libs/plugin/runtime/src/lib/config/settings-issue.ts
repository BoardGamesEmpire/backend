import type { DiagnosticParams } from '@boardgamesempire/plugin-manifest';
import { allowedValuesParam } from '@boardgamesempire/plugin-manifest';
import type { ErrorObject } from 'ajv/dist/2020';
import type { PluginConfigIssue } from './config-schema.errors';
import { shownIssueName } from './shown-issue-name';

/**
 * One schema violation as the issue the server answers (#1173). The validator
 * points at the object it was reading, so for a missing setting or an unknown
 * one its own path stops at the parent and only its English text names the
 * setting. `path` here always points at the setting itself.
 */
export function settingsIssueOf(error: ErrorObject): PluginConfigIssue {
  const values: Readonly<Record<string, unknown>> = error.params;
  const name = namedSetting(error, values);

  return {
    path: name === null ? error.instancePath : `${error.instancePath}/${pointerSegment(name)}`,
    keyword: error.keyword,
    message: error.message ?? error.keyword,
    params: isAboutName(error)
      ? { ...issueParams(error.keyword, values), nameRefused: true }
      : issueParams(error.keyword, values),
  };
}

/**
 * Whether the rule broken is about the setting's name, not its value. The
 * keyword alone can't say: `maxLength` may be either (#1173). An error raised
 * inside a `propertyNames` schema carries the name itself, and the one that
 * sums them up carries it in its params.
 */
function isAboutName(error: ErrorObject): boolean {
  return error.propertyName !== undefined || error.keyword === 'propertyNames';
}

/** The setting a violation is about, when the validator's own path stops at its parent. */
function namedSetting(error: ErrorObject, values: Readonly<Record<string, unknown>>): string | null {
  // Set on every error a `propertyNames` schema raises: the name is what broke
  // the rule, so there is no value for the path to reach.
  if (error.propertyName !== undefined) {
    return error.propertyName;
  }

  switch (error.keyword) {
    case 'dependencies':
    case 'dependentRequired':
    case 'required':
      return textOrNull(values['missingProperty']);
    case 'additionalProperties':
      return textOrNull(values['additionalProperty']);
    case 'unevaluatedProperties':
      return textOrNull(values['unevaluatedProperty']);
    case 'propertyNames':
      return textOrNull(values['propertyName']);
    default:
      return null;
  }
}

/**
 * The values each keyword's message is built from. Picked one by one, never
 * copied over whole: a plugin's schema can put any JSON in the validator's own
 * params, and none of it may reach a client as an object.
 */
function issueParams(keyword: string, values: Readonly<Record<string, unknown>>): DiagnosticParams {
  switch (keyword) {
    case 'dependencies':
    case 'dependentRequired':
      return scalarParam('property', values['property']);
    case 'type':
      return { types: typeNames(values['type']) };
    case 'enum':
      return Array.isArray(values['allowedValues']) ? allowedValuesParam(values['allowedValues']) : {};
    case 'const':
      return allowedValuesParam([values['allowedValue']]);
    case 'format':
    case 'multipleOf':
    case 'pattern':
      return scalarParam(keyword, values[keyword]);
    default:
      return scalarParam('limit', values['limit']);
  }
}

function scalarParam(name: string, value: unknown): DiagnosticParams {
  return typeof value === 'string' || typeof value === 'number' ? { [name]: value } : {};
}

/** The validator gives one type as text and several as a list. */
function typeNames(type: unknown): readonly string[] {
  return (Array.isArray(type) ? type : [type]).filter((name) => typeof name === 'string');
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A setting's name as one segment of a JSON pointer (RFC 6901), cut first so an escape is never split. */
function pointerSegment(name: string): string {
  return escapedPointerSegment(shownIssueName(name));
}

/** A name as one segment of a JSON pointer (RFC 6901), whole, as the validator writes it in a path of its own. */
export function escapedPointerSegment(name: string): string {
  return name.replace(/~/g, '~0').replace(/\//g, '~1');
}
