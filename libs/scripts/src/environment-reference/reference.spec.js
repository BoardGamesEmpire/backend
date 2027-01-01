'use strict';
const Joi = require('joi');

const { buildReference } = require('./reference');

const source = (schema, rest = {}) => ({
  reader: 'api',
  keys: Joi.object(schema).describe().keys,
  definitions: {},
  missing: [],
  ...rest,
});
const meta = { group: 'server' };
const groups = [
  { id: 'server', title: 'Server' },
  { id: 'redis', title: 'Redis' },
];
const build = (...sources) => buildReference({ groups, sources, outside: [] });
const described = (schema) => schema.description('d').meta(meta);
const entryOf = (schema, rest) => build(source({ A: described(schema) }, rest)).reference.variables[0];

describe('an entry from a schema', () => {
  it('builds an entry from a schema and its config (#2092)', () => {
    const { reference, problems } = build(
      source({ PORT: described(Joi.number().port().allow('')) }, { definitions: { PORT: { defaultValue: 33333 } } }),
    );

    expect(problems).toEqual([]);
    expect(reference.variables).toEqual([
      {
        name: 'PORT',
        group: 'server',
        readBy: ['api'],
        requiredInProduction: false,
        type: 'number',
        limits: ['a port number, 0 to 65535'],
        allowed: [],
        default: '33333',
        description: 'd',
        secret: false,
      },
    ]);
  });

  it.each([
    [
      "Joi's default over the config's, as at boot",
      Joi.string().default('joi'),
      { defaultValue: 'config' },
      'joi',
      undefined,
    ],
    [
      "the config's default where Joi's is empty, which reads as unset",
      Joi.string().allow('').default(''),
      { defaultValue: 'config' },
      'config',
      undefined,
    ],
    [
      "production's own default, and development's beside it",
      Joi.string(),
      { defaultValue: 'dev', defaultsFor: { production: 'prod' } },
      'prod',
      'dev',
    ],
    [
      'a development default where production has none',
      Joi.string(),
      { defaultsFor: { development: 'dev' } },
      null,
      'dev',
    ],
    ['an empty default as none', Joi.string().allow(''), { defaultValue: '' }, null, undefined],
    ['a false default as text', Joi.boolean(), { defaultValue: false }, 'false', undefined],
  ])('gives %s (#2092)', (_, schema, definition, expected, development) => {
    const entry = entryOf(schema, { definitions: { A: definition } });

    expect(entry.default).toBe(expected);
    expect(entry.developmentDefault).toBe(development);
  });

  it('takes required from Joi, and from what the configs report missing in production (#2092)', () => {
    const { variables } = build(
      source(
        { A: described(Joi.string().required()), B: described(Joi.string()), C: described(Joi.string()) },
        { missing: ['B'] },
      ),
    ).reference;

    expect(variables.map((v) => v.requiredInProduction)).toEqual([true, true, false]);
  });

  it('sorts by the order of the groups, then by name (#2092)', () => {
    const inRedis = Joi.string().description('d').meta({ group: 'redis' });
    const { variables } = build(
      source({ A: inRedis, C: described(Joi.string()), B: described(Joi.string()) }),
    ).reference;

    expect(variables.map((v) => v.name)).toEqual(['B', 'C', 'A']);
  });
});

describe('what an entry says a value may be', () => {
  it.each([
    ['integer', Joi.number().integer(), ['a whole number']],
    ['min and max on a number', Joi.number().min(1).max(5), ['at least 1', 'at most 5']],
    ['min and max on a string', Joi.string().min(2).max(5), ['at least 2 characters', 'at most 5 characters']],
    ['positive', Joi.number().positive(), ['more than 0']],
    ['uri', Joi.string().uri(), ['a URL']],
    ['uri with schemes', Joi.string().uri({ scheme: ['http', 'https'] }), ['a URL starting with http or https']],
    ['hostname', Joi.string().hostname(), ['a host name or IP address']],
    ['isoDate', Joi.string().isoDate(), ['an ISO 8601 date']],
    ['a named pattern', Joi.string().pattern(/x/, 'a bare filename'), ['a bare filename']],
    ['invalid', Joi.string().invalid('.', '..'), ['not . or ..']],
    [
      'custom and trim',
      Joi.string()
        .trim()
        .custom((value) => value),
      [],
    ],
    ['empty, as Joi.empty writes it', Joi.number().empty(''), []],
  ])('words %s (#2092)', (_, schema, limits) => {
    const { reference, problems } = build(source({ A: described(schema) }));

    expect(problems).toEqual([]);
    expect(reference.variables[0].limits).toEqual(limits);
  });

  it('lists the values valid() allows, without the empty one (#2092)', () => {
    expect(entryOf(Joi.string().valid('a', 'b').allow('')).allowed).toEqual(['a', 'b']);
    expect(entryOf(Joi.number().valid(1, 2)).allowed).toEqual(['1', '2']);
  });
});

describe('what has to be a problem', () => {
  it.each([
    ['no description', { A: Joi.string().meta(meta) }, {}, 'A: has no description'],
    ['no group', { A: Joi.string().description('d') }, {}, 'A: has no group'],
    [
      'an unknown group',
      { A: Joi.string().description('d').meta({ group: 'nope' }) },
      {},
      'A: has an unknown group, "nope"',
    ],
    [
      'a rule it has no words for',
      { A: described(Joi.string().email()) },
      {},
      'A: has a Joi rule this script can\'t describe, "email"',
    ],
    [
      'a rule that only warns',
      { A: described(Joi.string().max(1).warn()) },
      {},
      'A: has a Joi rule this script can\'t describe, "max"',
    ],
    [
      'a limit taken from another variable',
      { A: described(Joi.number().min(Joi.ref('B'))) },
      {},
      'A: has a Joi rule this script can\'t describe, "min"',
    ],
    [
      'a URL rule with options it has no words for',
      { A: described(Joi.string().uri({ allowRelative: true })) },
      {},
      'A: has a Joi rule this script can\'t describe, "uri"',
    ],
    [
      'a pattern with no name',
      { A: described(Joi.string().pattern(/x/)) },
      {},
      'A: has a pattern with no name; pass one as its second argument',
    ],
    [
      'a pattern that must not match',
      { A: described(Joi.string().pattern(/x/, { name: 'an x', invert: true })) },
      {},
      'A: has a Joi rule this script can\'t describe, "pattern"',
    ],
    [
      'a type it has no words for',
      { A: described(Joi.any()) },
      {},
      'A: has a Joi type this script can\'t describe, "any"',
    ],
    [
      'a flag it has no words for',
      { A: described(Joi.string().valid('a').insensitive()) },
      {},
      'A: has a Joi flag this script can\'t describe, "insensitive"',
    ],
    [
      'a forbidden variable',
      { A: described(Joi.string().forbidden()) },
      {},
      'A: has a Joi flag this script can\'t describe, "presence"',
    ],
    [
      'a value that empty() drops, other than the empty one',
      { A: described(Joi.string().empty('none')) },
      {},
      'A: has a Joi flag this script can\'t describe, "empty"',
    ],
    [
      'a condition',
      { A: described(Joi.string().when('B', { is: 'x', then: Joi.required() })) },
      {},
      'A: has a Joi feature this script can\'t describe, "whens"',
    ],
    [
      'preferences, which change what passes',
      { A: described(Joi.number().strict()) },
      {},
      'A: has a Joi feature this script can\'t describe, "preferences"',
    ],
    [
      'a value allowed around the rules',
      { A: described(Joi.number().min(64).allow(0)) },
      {},
      'A: allows "0" beside its rules, which this script can\'t describe',
    ],
    [
      'an allowed value taken from another variable',
      { A: described(Joi.string().valid(Joi.ref('B'))) },
      {},
      "A: has an allowed or refused value this script can't describe",
    ],
    [
      'a default made by a function',
      { A: described(Joi.string().default(() => 'x')) },
      {},
      "A: has a default this script can't describe",
    ],
    [
      "a config's default that isn't plain text",
      { A: described(Joi.string()) },
      { definitions: { A: { defaultValue: { a: 1 } } } },
      "A: has a default this script can't describe",
    ],
    [
      'a name that looks secret, unflagged',
      { A_PASSWORD: described(Joi.string()) },
      {},
      'A_PASSWORD: looks like a secret; set secret in its meta to true or false',
    ],
    [
      "a secret flag that isn't true or false",
      { A: Joi.string().description('d').meta({ group: 'server', secret: 'yes' }) },
      {},
      "A: has a secret flag that isn't true or false",
    ],
    ['a variable only a config reads', {}, { definitions: { B: {} } }, 'B: is read by api but is not in its schema'],
    ['a variable only reported missing', {}, { missing: ['B'] }, 'B: is read by api but is not in its schema'],
  ])('reports %s (#2092)', (_, schema, rest, problem) => {
    expect(build(source(schema, rest)).problems).toEqual([problem]);
  });

  // The list says "default" of production's, and names development's only where it differs.
  it('reports a default production has and development lacks (#2092)', () => {
    const inProduction = { definitions: { A: { defaultsFor: { production: 'x' } } } };

    expect(build(source({ A: described(Joi.string()) }, inProduction)).problems).toEqual([
      "A: has a default in production and none in development, which the list can't show",
    ]);
  });

  it.each(['_SECRET', '_PASSWORD', '_TOKEN', '_KEY'])('takes a name ending %s for a secret (#2092)', (ending) => {
    expect(build(source({ [`A${ending}`]: described(Joi.string()) })).problems).toHaveLength(1);
  });

  it('takes secret: false as an answer (#2092)', () => {
    const answered = Joi.string().description('d').meta({ group: 'server', secret: false });
    const { reference, problems } = build(source({ A_KEY: answered }));

    expect(problems).toEqual([]);
    expect(reference.variables[0].secret).toBe(false);
  });
});

describe('what a schema says of its variables together', () => {
  const variables = { A: described(Joi.string()), B: described(Joi.string()) };
  const whole = (joined, rest = {}) => source(variables, { descriptions: [joined.describe()], ...rest });
  const check = (values) => values;
  const schema = Joi.object(variables);

  it('takes one that says nothing of them together (#2092)', () => {
    expect(build(whole(schema)).problems).toEqual([]);
  });

  it.each([
    ['with()', schema.with('A', 'B'), 'feature', 'dependencies'],
    ['or()', schema.or('A', 'B'), 'feature', 'dependencies'],
    ['rename()', schema.rename('C', 'A'), 'feature', 'renames'],
    ['pattern()', schema.pattern(/x/, Joi.string()), 'feature', 'patterns'],
    ['strict()', schema.strict(), 'feature', 'preferences'],
    ['unknown()', schema.unknown(), 'flag', 'unknown'],
    ['min()', schema.min(1), 'rule', 'min'],
    ['custom()', schema.custom(check), 'rule', 'custom'],
    ['a named custom()', schema.custom(check, 'A must differ from B'), 'rule', 'custom: A must differ from B'],
  ])('reports %s, and whose schema has it (#2092)', (_, ruled, kind, part) => {
    expect(build(whole(ruled)).problems).toEqual([
      `api's schema: has a Joi ${kind} this script can't describe, "${part}"`,
    ]);
  });

  it('reports one in any of the schemas a process has (#2092)', () => {
    const both = source(variables, { descriptions: [schema.describe(), schema.or('A', 'B').describe()] });

    expect(build(both).problems).toHaveLength(1);
  });

  it("takes a custom rule its process is said to have described, and no other process's (#2092)", () => {
    const ruled = schema.custom(check, 'A must differ from B');
    const describedRules = ['A must differ from B'];

    expect(build(whole(ruled, { describedRules })).problems).toEqual([]);
    expect(build(whole(ruled, { describedRules }), whole(ruled, { reader: 'worker' })).problems).toEqual([
      'worker\'s schema: has a Joi rule this script can\'t describe, "custom: A must differ from B"',
    ]);
  });

  it('reports a second custom rule beside a described one (#2092)', () => {
    const ruled = schema.custom(check, 'A must differ from B').custom(check);

    expect(build(whole(ruled, { describedRules: ['A must differ from B'] })).problems).toEqual([
      'api\'s schema: has a Joi rule this script can\'t describe, "custom"',
    ]);
  });
});

describe('a variable several process roles read', () => {
  const inWorker = (schema, rest) => source(schema, { reader: 'worker', ...rest });

  it('merges it from the one that describes it (#2092)', () => {
    const { reference, problems } = build(source({ A: described(Joi.string()) }), inWorker({ A: Joi.string() }));

    expect(problems).toEqual([]);
    expect(reference.variables[0]).toMatchObject({ readBy: ['api', 'worker'], description: 'd' });
  });

  it('takes the defaults from the one that has them (#2092)', () => {
    const { reference, problems } = build(
      source({ A: described(Joi.string()) }),
      inWorker({ A: Joi.string() }, { definitions: { A: { defaultValue: 'x' } } }),
    );

    expect(problems).toEqual([]);
    expect(reference.variables[0].default).toBe('x');
  });

  it.each([
    ['description', described(Joi.string()), Joi.string().description('e')],
    ['group', described(Joi.string()), Joi.string().meta({ group: 'redis' })],
    ['secret', described(Joi.string()).meta({ secret: true }), Joi.string().meta({ secret: false })],
    ['type', described(Joi.string()), Joi.number()],
    ['limits', described(Joi.string()), Joi.string().min(1)],
    ['allowed', described(Joi.string()), Joi.string().valid('a')],
    ['required', described(Joi.string()), Joi.string().required()],
  ])('reports two process roles that give a different %s (#2092)', (field, first, second) => {
    expect(build(source({ A: first }), inWorker({ A: second })).problems).toEqual([
      `A: ${field} differs between api and worker`,
    ]);
  });

  it('reports two process roles that give a different default (#2092)', () => {
    const inProduction = (value) => ({ definitions: { A: { defaultValue: 'x', defaultsFor: { production: value } } } });
    const { problems } = build(
      source({ A: described(Joi.string()) }, inProduction('y')),
      inWorker({ A: Joi.string() }, inProduction('z')),
    );

    expect(problems).toEqual(['A: default differs between api and worker']);
  });

  it('reports a development default only one of them has (#2092)', () => {
    const { problems } = build(
      source({ A: described(Joi.string()) }, { definitions: { A: { defaultValue: 'x' } } }),
      inWorker({ A: Joi.string() }, { definitions: { A: { defaultValue: 'x', defaultsFor: { development: 'y' } } } }),
    );

    expect(problems).toEqual(['A: development default differs between api and worker']);
  });

  it('reports two process roles that disagree, and every problem at once (#2092)', () => {
    const { problems } = build(
      source({ A: described(Joi.string()), B: Joi.string().meta(meta) }),
      source({ A: described(Joi.number()) }, { reader: 'worker' }),
    );

    expect(problems).toEqual(['A: type differs between api and worker', 'B: has no description']);
  });

  it('says a problem they share only once (#2092)', () => {
    const schema = { A: described(Joi.string().email()) };

    expect(build(source(schema), inWorker(schema)).problems).toHaveLength(1);
  });
});

describe('an entry no schema declares', () => {
  const outsideEntry = {
    name: 'A',
    group: 'server',
    readBy: ['api'],
    requiredInProduction: false,
    type: 'string',
    limits: [],
    allowed: [],
    default: null,
    description: 'd',
    secret: false,
  };
  const withOutside = (entry, sources = []) => buildReference({ groups, sources, outside: [entry] });

  it('adds an entry no schema declares (#2092)', () => {
    expect(withOutside(outsideEntry)).toEqual({ reference: { groups, variables: [outsideEntry] }, problems: [] });
  });

  it('gives an entry with no secret answer secret: false (#2092)', () => {
    expect(withOutside({ ...outsideEntry, secret: undefined }).reference.variables[0].secret).toBe(false);
  });

  it('checks a development-only entry, and leaves it out (#2092)', () => {
    expect(withOutside({ ...outsideEntry, developmentOnly: true }).reference.variables).toEqual([]);
    expect(withOutside({ ...outsideEntry, developmentOnly: true, description: '' }).problems).toEqual([
      'A: has no description',
    ]);
  });

  it.each([
    [{ description: '' }, 'A: has no description'],
    [{ group: 'nope' }, 'A: has an unknown group, "nope"'],
    [{ name: 'A_SECRET', secret: undefined }, 'A_SECRET: looks like a secret; set secret in its meta to true or false'],
  ])('holds an entry no schema declares to the same checks: %j (#2092)', (change, problem) => {
    expect(withOutside({ ...outsideEntry, ...change }).problems).toEqual([problem]);
  });

  it('reports a variable both a schema and the hand-written file declare, and lists it once (#2092)', () => {
    const { reference, problems } = withOutside(outsideEntry, [source({ A: described(Joi.string()) })]);

    expect(problems).toEqual(['A: is in a schema, so remove it from outside-schemas.js']);
    expect(reference.variables).toHaveLength(1);
  });
});
