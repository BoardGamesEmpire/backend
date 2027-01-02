import type { Prisma } from '@bge/database';
import type { StoredCrossReference } from '@bge/gateway-registry';
import { createHash } from 'node:crypto';

/**
 * Locks each item, by its upstream and its id there, until the transaction
 * ends (#927). Two imports of one game at the same moment would otherwise both
 * find no match and both create it. Each takes the lock on every id the match
 * looks at before it looks, so the second waits, then finds what the first
 * stored.
 *
 * That covers only imports that share an id. Two items of one upstream that a
 * third names share none, and both can match the same game: a match also takes
 * {@link lockGame}.
 *
 * The locks are taken in one order, whatever order the ids come in, so two
 * imports that share several can't deadlock.
 */
export async function lockGameIdentities(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  identities: readonly StoredCrossReference[],
): Promise<void> {
  const keys = [...new Set(identities.map(lockKey))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
  }
}

/**
 * Locks the row of one game until the transaction ends (#927). Imports of one
 * game take it before they write what another of them may write too:
 *
 * - a match, so that no other import links the game meanwhile. The caller then
 *   looks for the match again, and sees any link an import that held the lock
 *   before it stored.
 * - the game's empty fields, so that one the DataGateway that brought the game
 *   has just stored isn't filled over.
 * - the game's lists, so that a DataGateway that fills them and the one that
 *   brought the game don't both write.
 * - the claim to announce the game, so that a link stored meanwhile can't be
 *   left out of it.
 *
 * It can't deadlock. An import takes it after every id lock, a transaction
 * locks one game, and nothing that writes a game waits for an id lock. Storing
 * a row that names a game takes a key-share lock on the game, which this mode
 * lets through; an update or a deletion of the game waits.
 *
 * NOTE: raw SQL because Prisma exposes no row-locking clause.
 */
export async function lockGame(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, gameId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM games WHERE id = ${gameId} FOR NO KEY UPDATE`;
}

/**
 * The signed 64-bit key `pg_advisory_xact_lock(bigint)` takes. Two items whose
 * keys collide only wait for each other when they needn't.
 */
function lockKey({ itemId, upstream }: StoredCrossReference): bigint {
  return createHash('sha1').update(`game-match:${upstream}:${itemId}`).digest().readBigInt64BE(0);
}
