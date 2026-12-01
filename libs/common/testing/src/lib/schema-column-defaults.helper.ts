import { getDMMF } from '@prisma/get-dmmf';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_ROOT } from './workspace-root.js';

/** The schema Prisma reads. A spec that reads it takes it as a test input, or a schema-only change replays a cached pass. */
const SCHEMA_DIR = join(WORKSPACE_ROOT, 'prisma');

/**
 * Each column of `model` with the value a row takes when an insert leaves it
 * out, from the schema: its `@default`, or null for an optional column with
 * none. A required column with no default, a list and a relation have no such
 * value and are left out.
 *
 * Code that stands in for a missing row copies these defaults by hand, so a
 * spec compares its copy with this, and a schema change that moves a default
 * fails the spec rather than leaving the copy behind (#1544).
 */
export function schemaColumnDefaults(model: string): Record<string, unknown> {
  const schemaFiles = readdirSync(SCHEMA_DIR, { encoding: 'utf8', recursive: true }).filter((file) =>
    file.endsWith('.prisma'),
  );
  const schema = getDMMF({
    datamodel: schemaFiles.map((file) => [file, readFileSync(join(SCHEMA_DIR, file), 'utf8')]),
  });

  if (!('datamodel' in schema)) {
    throw schema.error;
  }

  const found = schema.datamodel.models.find(({ name }) => name === model);

  if (!found) {
    throw new Error(`the schema has no model named ${model}`);
  }

  return Object.fromEntries(
    found.fields
      .filter(({ kind, isList }) => kind !== 'object' && !isList)
      .filter((field) => field.default !== undefined || !field.isRequired)
      .map((field) => [field.name, field.default ?? null]),
  );
}
