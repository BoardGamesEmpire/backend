'use strict';
/**
 * The columns that hold a household id or a user id, for each Prisma model.
 *
 * A household or a user may consent to a core permission for a plugin only
 * when its conditions hold every row to that unit's own id (#591). An
 * equality on the id binds only if the field holds that kind of id: a text
 * field set to a household's id would put any row with that text inside the
 * household's consent (#994). The schema already says which fields those are,
 * as foreign keys, so this reads them from it at generate time and writes them
 * beside the generated client. `bindsConsentUnit` reads the result. Nothing
 * reads the schema at runtime, so images ship neither it nor the parser.
 *
 * An id column is that model's own `id`, or a foreign key to `Household.id`
 * or `User.id` whose field is one of the {@link OWNERSHIP_COLUMNS}. Most
 * foreign keys under another name record some other part a user played, such
 * as who created, approved or reviewed the row, and the row isn't theirs: one
 * user's consent to it would reach rows of everyone else's they had touched
 * (#1138). Some do name the row's owner or a party to it (`GameLoan.lenderId`,
 * `Apikey.referenceId`, `Friendship.requesterId`); they bind nothing either
 * until they are listed, which #315 does when a plugin needs one. A foreign
 * key that references another column of User (`email`, say) holds that
 * column's value, not an id, so it does not count either.
 *
 * Each relation field is recorded with the model it points to, so a relation
 * filter can be judged against the related model's columns. A relation whose
 * foreign key points to Household or User is left out unless that key is an
 * id column by the rule above, whichever side the key sits on: otherwise
 * `createdBy: { is: { id } }` would bind where `createdById` does not, and so
 * would `createdEvents: { some: { householdId } }` on User (#1138).
 */
const fs = require('node:fs');
const path = require('node:path');

const { listFiles } = require('./list-files');

const UNIT_ID_COLUMNS_FILE = 'unit-id-columns.ts';

/** The models whose ids a consent unit names. */
const UNIT_MODELS = ['Household', 'User'];

/**
 * The foreign-key fields that make a row belong to a household or a user
 * (#1138). An allowlist, so a new foreign key binds nothing until it is
 * added here: an ownership column under another name, `lenderId` say, is
 * listed when a plugin needs to consent to it (#315).
 */
const OWNERSHIP_COLUMNS = ['householdId', 'ownerId', 'userId'];

function generatedDir(workspaceRoot) {
  return path.join(workspaceRoot, 'libs', 'database', 'src', 'lib', 'generated');
}

/**
 * Every schema file Prisma reads, as `[relativePath, content]` pairs in path
 * order. The migrations directory holds no schema.
 */
function readSchemaFiles(workspaceRoot) {
  const schemaDir = path.join(workspaceRoot, 'prisma');
  const migrationsDir = path.join(schemaDir, 'migrations');

  return listFiles(schemaDir, (file) => file.endsWith('.prisma') && !file.startsWith(migrationsDir + path.sep)).map(
    (file) => [path.relative(workspaceRoot, file), fs.readFileSync(file, 'utf8')],
  );
}

/** A model's single-field primary key, or undefined for a composite or missing one. */
function idOf(model) {
  const ids = model.fields.filter((field) => field.isId);

  return ids.length === 1 ? ids[0].name : undefined;
}

const sortedUnique = (names) => [...new Set(names)].sort();

/**
 * The relation field that holds a relation's foreign key: `field` itself, or
 * the field on the other side that names the same relation. Undefined for a
 * relation Prisma keeps in a join table, which this schema has none of.
 */
function foreignKeySide(field, models) {
  if ((field.relationFromFields ?? []).length > 0) {
    return field;
  }

  return models
    .get(field.type)
    ?.fields.find(
      (other) =>
        other !== field &&
        other.kind === 'object' &&
        other.relationName === field.relationName &&
        (other.relationFromFields ?? []).length > 0,
    );
}

/**
 * The ownership column a foreign-key relation field joins through, when it
 * points to a unit model's id; undefined for any other relation field.
 */
function ownershipColumnOf(field, unitIds) {
  const targetId = unitIds.get(field.type);
  const from = field.relationFromFields ?? [];
  const to = field.relationToFields ?? [];

  return targetId !== undefined &&
    from.length === 1 &&
    to.length === 1 &&
    to[0] === targetId &&
    OWNERSHIP_COLUMNS.includes(from[0])
    ? from[0]
    : undefined;
}

/**
 * Whether a binding may follow a relation filter (#1138): yes unless its
 * foreign key points to Household or User through a column that isn't an
 * ownership column. A join-table relation is left out too, as nothing says
 * whose its rows are.
 */
function isTraversable(field, models, unitIds) {
  const key = foreignKeySide(field, models);

  if (key === undefined) {
    return false;
  }

  return !unitIds.has(key.type) || ownershipColumnOf(key, unitIds) !== undefined;
}

/**
 * For each model, by name: the scalar fields holding a Household id and a
 * User id, and the target model of each relation field a binding may
 * follow. Pure; takes
 * `getDMMF(...).datamodel`.
 */
function deriveUnitIdColumns(datamodel) {
  const models = new Map(datamodel.models.map((model) => [model.name, model]));
  const unitIds = new Map(UNIT_MODELS.map((name) => [name, models.has(name) ? idOf(models.get(name)) : undefined]));
  const columns = {};

  for (const model of [...datamodel.models].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const found = { Household: [], User: [] };
    const relations = {};

    if (unitIds.has(model.name) && unitIds.get(model.name) !== undefined) {
      found[model.name].push(unitIds.get(model.name));
    }

    for (const field of model.fields) {
      if (field.kind !== 'object') {
        continue;
      }

      if (isTraversable(field, models, unitIds)) {
        relations[field.name] = field.type;
      }

      const column = ownershipColumnOf(field, unitIds);

      if (column !== undefined) {
        found[field.type].push(column);
      }
    }

    columns[model.name] = {
      Household: sortedUnique(found.Household),
      User: sortedUnique(found.User),
      relations: Object.fromEntries(
        Object.keys(relations)
          .sort()
          .map((name) => [name, relations[name]]),
      ),
    };
  }

  return columns;
}

function renderUnitIdColumns(columns) {
  return [
    '// AUTO-GENERATED by libs/scripts/src/prisma-generate/unit-id-columns.js (database `generate` target).',
    '// Do not edit: the next `prisma generate` rewrites it from the schema in prisma/.',
    '',
    '/**',
    ' * The fields of one model that hold a consent unit id, and where its',
    ' * relations lead. `bindsConsentUnit` accepts a unit id only on these',
    ' * fields (#994).',
    ' */',
    'export interface ModelUnitIdColumns {',
    // Members in the order and layout lint asks of hand-written code: sorted
    // case-insensitively (#1374), and a blank line around each documented one (#1318).
    "  /** Scalar fields holding the id of the Household a row belongs to: ownership foreign keys to `Household.id`, and Household's own `id`. */",
    '  readonly Household: readonly string[];',
    '',
    "  /** Each relation field a binding may follow, and the model it points to: none whose foreign key to Household or User isn't an ownership column (#1138). */",
    '  readonly relations: Readonly<Record<string, string>>;',
    '',
    "  /** Scalar fields holding the id of the User a row belongs to: ownership foreign keys to `User.id`, and User's own `id`. */",
    '  readonly User: readonly string[];',
    '}',
    '',
    '/** Every Prisma model in the schema this build was generated from, by name. */',
    `export const UNIT_ID_COLUMNS: Readonly<Record<string, ModelUnitIdColumns>> = ${JSON.stringify(columns, null, 2)};`,
    '',
  ].join('\n');
}

function writeUnitIdColumns(workspaceRoot) {
  // Loaded here, not at the top: client-state.js reads this module's file
  // name on every generate run, including the "already current" path, which
  // must not load the parser.
  const { getDMMF } = require('@prisma/get-dmmf');
  const result = getDMMF({ datamodel: readSchemaFiles(workspaceRoot) });

  if (!result.datamodel) {
    throw new Error(`unit-id columns: ${result.error?.message ?? result.reason ?? 'getDMMF returned no datamodel'}`);
  }

  const target = path.join(generatedDir(workspaceRoot), UNIT_ID_COLUMNS_FILE);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, renderUnitIdColumns(deriveUnitIdColumns(result.datamodel)));

  return target;
}

module.exports = {
  OWNERSHIP_COLUMNS,
  UNIT_ID_COLUMNS_FILE,
  deriveUnitIdColumns,
  renderUnitIdColumns,
  writeUnitIdColumns,
};
