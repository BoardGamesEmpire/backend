import type { DatabaseService } from '@bge/database';
import { Upstream } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { createHash } from 'node:crypto';
import { lockGame, lockGameIdentities } from './match-lock';

describe('lockGameIdentities (#927)', () => {
  let tx: MockDatabaseService;

  const steam = (itemId: string) => ({ itemId, upstream: Upstream.Steam });
  const igdb = (itemId: string) => ({ itemId, upstream: Upstream.IGDB });

  beforeEach(() => {
    tx = createMockDatabaseService();
  });

  const lock = (...identities: ReturnType<typeof igdb | typeof steam>[]) =>
    lockGameIdentities(tx as unknown as DatabaseService, identities);

  const locked = () => tx.$executeRaw.mock.calls.map(([, key]) => key);

  it('takes a lock of the transaction on the upstream and id', async () => {
    await lock(steam('620'));

    const [[query]] = tx.$executeRaw.mock.calls;
    expect(rawQueryText(query)).toBe('SELECT pg_advisory_xact_lock(?)');
    expect(locked()).toEqual([createHash('sha1').update('game-match:Steam:620').digest().readBigInt64BE(0)]);
  });

  it('takes one lock for each identity, however often it is named', async () => {
    await lock(steam('620'), igdb('620'), steam('620'));

    expect(new Set(locked()).size).toBe(2);
    expect(locked()).toHaveLength(2);
  });

  // Two imports that took the same two locks in opposite orders would each wait
  // for the other.
  it('takes them in one order, whatever order they are named in', async () => {
    const identities = [steam('620'), igdb('71'), steam('400'), igdb('72'), steam('440')];

    await lock(...identities);
    const first = locked();
    tx.$executeRaw.mockClear();
    await lock(...identities.reverse());

    expect(locked()).toEqual(first);
    expect(first).toEqual([...first].sort((a, b) => (BigInt(a as bigint) < BigInt(b as bigint) ? -1 : 1)));
  });

  it('takes none when there is nothing to match on', async () => {
    await lock();

    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('lockGame (#927)', () => {
  // The mode a foreign key's own lock on the game doesn't wait for, so the
  // writes that only name the game go on.
  it("locks the game's row, without holding up the writes that name it", async () => {
    const tx = createMockDatabaseService();

    await lockGame(tx as unknown as DatabaseService, 'game-1');

    const [[query, gameId]] = tx.$queryRaw.mock.calls;
    expect(rawQueryText(query)).toBe('SELECT id FROM games WHERE id = ? FOR NO KEY UPDATE');
    expect(gameId).toBe('game-1');
  });
});
