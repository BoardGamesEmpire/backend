'use strict';
/**
 * Turns the Joi descriptions of the apps' schemas, and the defaults their
 * configs read, into the entries of the environment variable list (#2092).
 * Whatever it can't put into words is a problem, never left out: an operator
 * would read a missing limit as no limit.
 */
const { isDeepStrictEqual } = require('node:util');

const TYPES = ['string', 'number', 'boolean'];

const SECRET_NAME = /(SECRET|PASSWORD|TOKEN|_KEY)$/;

/** The parts of a description read here, and those that say nothing about what passes. */
const FEATURES = ['type', 'flags', 'rules', 'allow', 'invalid', 'metas', 'notes', 'tags', 'examples'];

const FLAGS = ['description', 'default', 'presence', 'only', 'empty', 'label'];

/** The same for a whole schema, where `keys` is read one variable at a time. */
const SCHEMA_FEATURES = ['type', 'keys', 'flags', 'rules', 'metas', 'notes', 'tags', 'examples'];

const SCHEMA_FLAGS = ['description', 'label'];

/** What `Joi.empty('')` describes: `''` counts as unset, as `@bge/env` reads it. */
const EMPTY_STRING = { type: 'any', flags: { only: true }, allow: [''] };

/** Joins `a`, `b` and `c` as "a, b or c". */
function either(values) {
  return values.length > 1 ? `${values.slice(0, -1).join(', ')} or ${values.at(-1)}` : String(values[0]);
}

function isPlain(value) {
  return ['string', 'number', 'boolean'].includes(typeof value);
}

/** A rule that takes no argument, in words; with one, it means something else. */
const bare = (words) => (args) => (args === undefined ? words : undefined);

/** `min` and `max`. A limit that refers to another variable has no words. */
const bound =
  (words) =>
  ({ limit, ...rest }, type) => {
    if (typeof limit !== 'number' || Object.keys(rest).length > 0) {
      return undefined;
    }

    return type === 'string' ? `${words} ${limit} characters` : `${words} ${limit}`;
  };

function urlWords({ options: { scheme, ...rest } = {} } = {}) {
  const schemes = [scheme ?? []].flat();
  if (Object.keys(rest).length > 0 || !schemes.every((each) => typeof each === 'string')) {
    return undefined;
  }

  return schemes.length === 0 ? 'a URL' : `a URL starting with ${either(schemes)}`;
}

/**
 * Each Joi rule this can describe. A rule answers its words, null where the
 * variable's description has to say what it does, or undefined where it was
 * given something that has no words.
 */
const RULES = {
  custom: () => null,
  hostname: bare('a host name or IP address'),
  integer: bare('a whole number'),
  isoDate: bare('an ISO 8601 date'),
  max: bound('at most'),
  min: bound('at least'),
  pattern: ({ options: { name, invert, ...rest } = {} }) => (invert || Object.keys(rest).length > 0 ? undefined : name),
  port: bare('a port number, 0 to 65535'),
  sign: ({ sign }) => (sign === 'positive' ? 'more than 0' : undefined),
  trim: () => null,
  uri: urlWords,
};

function limitsFrom({ type, rules = [] }, complain) {
  const limits = [];

  for (const { name, args, warn } of rules) {
    if (name === 'pattern' && args.options?.name === undefined) {
      complain('has a pattern with no name; pass one as its second argument');
      continue;
    }

    // A rule that only warns lets the value through, so it limits nothing.
    const words = !warn && Object.hasOwn(RULES, name) ? RULES[name](args, type) : undefined;
    if (words === undefined) {
      complain(`has a Joi rule this script can't describe, "${name}"`);
    } else if (words !== null) {
      limits.push(words);
    }
  }

  return limits;
}

/** The values `valid()` names, and the limit `invalid()` sets. */
function valuesFrom({ flags = {}, allow = [], invalid = [] }, complain) {
  if (![...allow, ...invalid].every((value) => isPlain(value))) {
    complain("has an allowed or refused value this script can't describe");
    return { allowed: [], refused: [] };
  }

  const named = allow.filter((value) => value !== '').map(String);
  const refused = invalid.filter((value) => value !== '');

  if (!flags.only) {
    for (const value of named) {
      complain(`allows "${value}" beside its rules, which this script can't describe`);
    }
  }

  return { allowed: flags.only ? named : [], refused: refused.length > 0 ? [`not ${either(refused)}`] : [] };
}

/** A default as text. `''` is none, since `@bge/env` reads it as unset. */
function defaultText(value, complain) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }

  if (!isPlain(value)) {
    complain("has a default this script can't describe");
    return undefined;
  }

  return String(value);
}

/**
 * Joi writes its default into `process.env` before a config reads it, so that
 * one wins. Otherwise a config's default for the environment wins over its
 * plain one, as `@bge/env` picks them.
 */
function defaultsFrom({ flags = {} }, { defaultValue, defaultsFor = {} }, complain) {
  const fromJoi = defaultText(flags.default, complain);
  if (fromJoi !== undefined) {
    return { default: fromJoi, developmentDefault: fromJoi };
  }

  const inProduction = defaultText(defaultsFor.production ?? defaultValue, complain);
  const developmentDefault = defaultText(defaultsFor.development ?? defaultValue, complain);

  // An entry names development's default only where it differs, so one without
  // it reads as the same default in both.
  if (inProduction !== undefined && developmentDefault === undefined) {
    complain("has a default in production and none in development, which the list can't show");
  }

  return { default: inProduction, developmentDefault };
}

/**
 * What a whole schema says of its variables together, such as `.or()`, which no
 * variable's own description shows. A custom rule passes only by name, once a
 * variable's description says what it does.
 */
function checkSchema(description, describedRules, complain) {
  for (const feature of Object.keys(description)) {
    if (!SCHEMA_FEATURES.includes(feature)) {
      complain(`has a Joi feature this script can't describe, "${feature}"`);
    }
  }

  for (const flag of Object.keys(description.flags ?? {})) {
    if (!SCHEMA_FLAGS.includes(flag)) {
      complain(`has a Joi flag this script can't describe, "${flag}"`);
    }
  }

  for (const { name, args } of description.rules ?? []) {
    const ruleName = name === 'custom' ? args.description : undefined;
    if (ruleName === undefined || !describedRules.includes(ruleName)) {
      complain(
        `has a Joi rule this script can't describe, "${ruleName === undefined ? name : `${name}: ${ruleName}`}"`,
      );
    }
  }
}

/** What one process says of one variable its schema declares. */
function factsFrom(name, { reader, keys, definitions, missing }, complain) {
  const description = keys[name];
  const { flags = {}, metas = [], type } = description;
  const meta = Object.assign({}, ...metas);

  if (meta.secret !== undefined && typeof meta.secret !== 'boolean') {
    complain("has a secret flag that isn't true or false");
  }

  const facts = {
    reader,
    type,
    description: flags.description,
    group: meta.group,
    secret: typeof meta.secret === 'boolean' ? meta.secret : undefined,
    required: flags.presence === 'required' || missing.includes(name),
    limits: [],
    allowed: [],
  };

  if (!TYPES.includes(type)) {
    complain(`has a Joi type this script can't describe, "${type}"`);
    return facts;
  }

  for (const feature of Object.keys(description)) {
    if (!FEATURES.includes(feature)) {
      complain(`has a Joi feature this script can't describe, "${feature}"`);
    }
  }

  for (const [flag, value] of Object.entries(flags)) {
    const understood =
      FLAGS.includes(flag) &&
      (flag !== 'presence' || value !== 'forbidden') &&
      (flag !== 'empty' || isDeepStrictEqual(value, EMPTY_STRING));
    if (!understood) {
      complain(`has a Joi flag this script can't describe, "${flag}"`);
    }
  }

  const { allowed, refused } = valuesFrom(description, complain);

  return {
    ...facts,
    allowed,
    limits: [...limitsFrom(description, complain), ...refused],
    ...defaultsFrom(description, definitions[name] ?? {}, complain),
  };
}

/**
 * The fields the processes reading a variable must agree on. Where a field is
 * optional, a process that gives none doesn't disagree.
 */
const SHARED_FIELDS = [
  { field: 'description', optional: true },
  { field: 'group', optional: true },
  { field: 'secret', optional: true },
  { field: 'type' },
  { field: 'limits' },
  { field: 'allowed' },
  { field: 'default', optional: true },
  { field: 'developmentDefault', label: 'development default', optional: true },
  { field: 'required' },
];

function merge(name, facts, complain) {
  const merged = { name, readBy: [...new Set(facts.map(({ reader }) => reader))] };

  for (const { field, label = field, optional } of SHARED_FIELDS) {
    const givers = optional ? facts.filter((each) => each[field] !== undefined) : facts;
    const [first, ...others] = givers;
    const comparable = (each) => (Array.isArray(each[field]) ? [...each[field]].sort() : each[field]);
    const other = others.find((each) => !isDeepStrictEqual(comparable(each), comparable(first)));

    if (other !== undefined) {
      complain(`${label} differs between ${first.reader} and ${other.reader}`);
    }

    merged[field] = first?.[field];
  }

  merged.requiredInProduction = facts.some(({ required }) => required);

  return merged;
}

/** What every entry needs, whether a schema declares it or not. */
function checkAnswers({ name, description, group, secret }, groupIds, complain) {
  if (!description) {
    complain('has no description');
  }

  if (!group) {
    complain('has no group');
  } else if (!groupIds.includes(group)) {
    complain(`has an unknown group, "${group}"`);
  }

  if (secret === undefined && SECRET_NAME.test(name)) {
    complain('looks like a secret; set secret in its meta to true or false');
  }
}

/** The order of the fields here is their order in the committed list. */
function toEntry(merged) {
  const { developmentDefault } = merged;

  return {
    name: merged.name,
    group: merged.group,
    readBy: merged.readBy,
    requiredInProduction: merged.requiredInProduction,
    type: merged.type,
    limits: merged.limits,
    allowed: merged.allowed,
    default: merged.default ?? null,
    ...(developmentDefault !== undefined && developmentDefault !== merged.default && { developmentDefault }),
    description: merged.description,
    secret: merged.secret ?? false,
  };
}

/** By code unit, so the order doesn't change with the locale of whoever generates the list. */
function compare(a, b) {
  if (a === b) {
    return 0;
  }

  return a < b ? -1 : 1;
}

/**
 * @param {object} input
 * @param {{ id: string, title: string }[]} input.groups in page order
 * @param {{ reader: string, keys: object, definitions: object, missing: string[],
 *   descriptions?: object[], describedRules?: string[] }[]} input.sources
 *   one per process: `keys` is its schema's `describe().keys`, `definitions`
 *   what its configs hand `env.provideMany`, by variable, and `missing` what
 *   they report missing in production. `descriptions` is the whole
 *   `describe()` of each of its schemas, and `describedRules` the names of the
 *   custom rules on them that a variable's description already states
 * @param {object[]} input.outside entries no schema declares; a
 *   `developmentOnly` one is checked and left out
 * @returns {{ reference: { groups: object[], variables: object[] }, problems: string[] }}
 */
function buildReference({ groups, sources, outside }) {
  const groupIds = groups.map(({ id }) => id);
  const problems = new Map();
  const complainOf = (name) => (text) => problems.set(`${name}: ${text}`, name);
  const declared = new Map();

  for (const source of sources) {
    const keys = source.keys ?? {};

    for (const description of source.descriptions ?? []) {
      checkSchema(description, source.describedRules ?? [], complainOf(`${source.reader}'s schema`));
    }

    for (const name of Object.keys(keys)) {
      const facts = factsFrom(name, source, complainOf(name));
      declared.set(name, [...(declared.get(name) ?? []), facts]);
    }

    // The operator gets no validation for these, and the list no entry.
    for (const name of [...Object.keys(source.definitions), ...source.missing]) {
      if (!Object.hasOwn(keys, name)) {
        complainOf(name)(`is read by ${source.reader} but is not in its schema`);
      }
    }
  }

  const variables = [];

  for (const [name, facts] of declared) {
    const merged = merge(name, facts, complainOf(name));
    checkAnswers(merged, groupIds, complainOf(name));
    variables.push(toEntry(merged));
  }

  for (const entry of outside) {
    if (declared.has(entry.name)) {
      complainOf(entry.name)('is in a schema, so remove it from outside-schemas.js');
      continue;
    }

    checkAnswers(entry, groupIds, complainOf(entry.name));

    if (!entry.developmentOnly) {
      variables.push(toEntry(entry));
    }
  }

  variables.sort((a, b) => groupIds.indexOf(a.group) - groupIds.indexOf(b.group) || compare(a.name, b.name));

  return {
    reference: { groups, variables },
    problems: [...problems].sort(([, a], [, b]) => compare(a, b)).map(([line]) => line),
  };
}

module.exports = { buildReference };
