import type { Plugin, Prisma } from '@bge/database';
import { sqlStateOfError } from '@bge/database';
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
