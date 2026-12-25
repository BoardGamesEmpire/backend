import type { Prisma } from '@bge/database';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';

/**
 * The name of the advisory lock on one plugin artifact, by its checksum
 * (#1180). Postgres derives the 64-bit key from it, as it does for the
 * permission catalog's lock (`CATALOG_EDIT_LOCK_NAME`), and all of them share
 * one keyspace: a collision would only make two unrelated writers wait for
 * each other, never let either skip a lock.
 */
export const pluginArtifactLockName = (sha256: PluginArtifactSha256): string => `bge:plugin-artifact:${sha256}`;

/**
 * How long a transaction that takes a plugin artifact's lock may stay open,
 * the wait for the lock included (#1180). Placement and the artifact sweep
 * move a directory under the lock, and on slow network storage that can pass
 * Prisma's default of five seconds: a post would then fail after its whole
 * archive was downloaded and extracted.
 *
 * Every transaction that takes the lock uses it, those that write only a row
 * included. One waiting began after the one it waits for, so with the same
 * limit it is still there when the other's time runs out. On a shorter limit,
 * a booting process would give up on its load record behind a slow sweep, and
 * load from a directory that sweep is about to move.
 */
export const PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Takes the lock on one plugin artifact until the transaction ends (#1180).
 * Everything that decides whether the artifact's directory stays takes it:
 *
 * - placement, which puts the directory there or touches the one it finds;
 * - every write of a plugin load record, which names the directory;
 * - the artifact sweep, which asks again what names the directory and moves
 *   it away only when nothing does.
 *
 * So a re-post or a load either commits before the sweep asks, and the sweep
 * keeps the directory, or waits for the sweep, and then finds the directory
 * gone rather than losing it halfway.
 *
 * Call it as the transaction's first statement. A transaction takes one of
 * these locks, and takes it before any row lock, so one that waits for it
 * holds nothing another holder could be waiting for. Keep the work under it
 * short: a recursive delete belongs after the transaction.
 *
 * Pass `PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS` as the transaction's
 * `timeout`. When it runs out, Postgres lets the lock go while the callback
 * runs on, and only the transaction's next statement, or its commit, fails.
 * So work that can't be undone by a failed commit, as the sweep's move can't,
 * comes straight after a statement on the transaction.
 *
 * The transaction must run at READ COMMITTED, the default. Each statement
 * after the wait then takes a fresh snapshot and sees what the last holder
 * committed; at a stricter level the whole transaction would read what was
 * there before the wait.
 */
export const lockPluginArtifact = async (tx: Prisma.TransactionClient, sha256: PluginArtifactSha256): Promise<void> => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${pluginArtifactLockName(sha256)}, 0))`;
};
