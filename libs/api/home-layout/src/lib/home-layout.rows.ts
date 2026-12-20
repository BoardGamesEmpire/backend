import type { DatabaseService, Prisma } from '@bge/database';
import { isPlainJsonObject } from '@boardgamesempire/plugin-manifest';
import type { HomeLayoutEntry } from './home-layout-entries';
import type { StoredLayout } from './home-layout.view';

/** The columns a home layout is read with, a user's own or the default (#1830). */
export const LAYOUT_SELECT = {
  entries: true,
  id: true,
  updatedAt: true,
  version: true,
} as const satisfies Prisma.UserHomeLayoutSelect & Prisma.DefaultHomeLayoutSelect;

/**
 * The next home layout version (#1830), from the sequence that numbers every
 * layout's versions, a user's own and the default. A version is therefore
 * never reused, not even after a layout is removed and saved again, so a
 * device holding a version from before the removal gets a 409 rather than
 * overwriting the new layout. Creates and updates both take it from here:
 * the column has no default, since Prisma reads a sequence default as its own
 * autoincrement and would drop the shared sequence in its next migration.
 */
export async function nextLayoutVersion(db: DatabaseService): Promise<number> {
  const [{ version }] = await db.$queryRaw<[{ version: number }]>`
    SELECT nextval('home_layout_versions')::integer AS version
  `;

  return version;
}

/** A home layout row as {@link LAYOUT_SELECT} reads it. */
export interface LayoutRow {
  readonly entries: Prisma.JsonValue;
  readonly id: string;
  readonly updatedAt: Date;
  readonly version: number;
}

/**
 * A stored layout from its row (#1830). Every row was written from checked
 * entries, so nothing is dropped in practice; an entry of any other shape is
 * left out rather than failing the read.
 */
export function toStoredLayout(row: LayoutRow): StoredLayout {
  const entries = Array.isArray(row.entries) ? row.entries.flatMap(entryFromJson) : [];

  return { entries, id: row.id, updatedAt: row.updatedAt, version: row.version };
}

function entryFromJson(value: Prisma.JsonValue): HomeLayoutEntry[] {
  if (!isPlainJsonObject(value)) {
    return [];
  }

  const { hidden, id, settings } = value;
  if (typeof id !== 'string' || typeof hidden !== 'boolean') {
    return [];
  }

  return [isPlainJsonObject(settings) ? { hidden, id, settings } : { hidden, id }];
}

/**
 * Checked entries as Prisma's JSON value (#1830). Rebuilt rather than cast,
 * so the compiler sees every value is JSON for both writes and CASL checks.
 */
export function toJsonEntries(entries: readonly HomeLayoutEntry[]): Prisma.JsonArray {
  return entries.map((entry) =>
    entry.settings === undefined
      ? { hidden: entry.hidden, id: entry.id }
      : { hidden: entry.hidden, id: entry.id, settings: toJsonObject(entry.settings) },
  );
}

function toJsonObject(value: Record<string, unknown>): Prisma.JsonObject {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJsonValue(item)]));
}

/** A JSON value parsed from a request body, as Prisma's JSON type. Nothing but JSON reaches it. */
function toJsonValue(value: unknown): Prisma.JsonValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toJsonValue);
  }

  if (isPlainJsonObject(value)) {
    return toJsonObject(value);
  }

  return null;
}
