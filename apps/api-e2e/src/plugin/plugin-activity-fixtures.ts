import type { Plugin, Prisma } from '@bge/database';
import { PluginGrantScope, SERVER_SCOPE_SENTINEL, sqlStateOfError } from '@bge/database';
import { inspect } from 'node:util';
import type { TestDatabase } from '../support/test-db';
import { pluginRowData } from './plugin-row-fixtures';

/** A plugin row for a plugin activity spec to count against (#67). */
export function arrangeActivityPlugin(
  db: TestDatabase,
  overrides: Partial<Prisma.PluginUncheckedCreateInput> = {},
): Promise<Plugin> {
  return db.client.plugin.create({ data: pluginRowData(overrides) });
}

/**
 * The SQLSTATE a write was refused with, read with the store's own reader
 * (`sqlStateOfError`), or `accepted` when Postgres took it (#67). Anything it
 * can't read prints the payload, so a change in Prisma's error shape shows
 * what it became.
 */
export async function outcomeOf(write: Promise<unknown>): Promise<string> {
  try {
    await write;

    return 'accepted';
  } catch (error) {
    return sqlStateOfError(error) ?? `unrecognised: ${inspect(error, { depth: 6 })}`;
  }
}

/**
 * The columns that key a bucket to one consent unit (#67): its consent scope
 * and id, and the household or user row it belongs to, for the cascade.
 */
export interface ActivityUnitColumns {
  readonly householdId: string | null;
  readonly scopeId: string;
  readonly scopeType: PluginGrantScope;
  readonly userId: string | null;
}

/** The Server unit's bucket columns: the sentinel scope id the recorder writes for it. */
export const SERVER_UNIT_COLUMNS: ActivityUnitColumns = {
  scopeType: PluginGrantScope.Server,
  scopeId: SERVER_SCOPE_SENTINEL,
  householdId: null,
  userId: null,
};

/** A household unit's bucket columns. */
export const householdUnitColumns = (householdId: string): ActivityUnitColumns => ({
  scopeType: PluginGrantScope.Household,
  scopeId: householdId,
  householdId,
  userId: null,
});

/** A user unit's bucket columns. */
export const userUnitColumns = (userId: string): ActivityUnitColumns => ({
  scopeType: PluginGrantScope.User,
  scopeId: userId,
  householdId: null,
  userId,
});

/** The keys that would name a household or a user. */
const UNIT_ID_KEYS = new Set(['scopeId', 'householdId', 'userId']);

/** Every key anywhere in a JSON value, however deeply nested. */
function keysIn(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysIn);
  }

  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, nested]) => [key, ...keysIn(nested)]);
  }

  return [];
}

/**
 * Asserts that an activity read's body names no household or user (#67):
 * none of the given ids appears anywhere in it, and no key that would carry
 * one does either.
 */
export function expectNamesNoUnit(body: unknown, ids: readonly string[]): void {
  const text = JSON.stringify(body);

  for (const id of ids) {
    expect(text).not.toContain(id);
  }

  expect(keysIn(body).filter((key) => UNIT_ID_KEYS.has(key))).toEqual([]);
}
