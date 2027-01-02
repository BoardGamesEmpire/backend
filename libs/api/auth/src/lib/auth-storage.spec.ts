import type { Redis } from '@bge/redis';
import Keyv from 'keyv';
import { EventEmitter } from 'node:events';
import type { CompleteAuthStorage, SessionEnding } from './auth-storage';
import { createAuthStorage, createRedisAuthStorage } from './auth-storage';
import type { StorageFailureRecord } from './storage-failure-record';
import { withStorageFailureRecord } from './storage-failure-record';

/** An in-memory store that raises failures, as the api's Redis-backed one is built to. */
const memoryStore = () => new Keyv();

describe('createAuthStorage', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-10-20T12:00:00Z') }));
  afterEach(() => jest.useRealTimers());

  it('keeps an entry for as many seconds as better-auth asks, not that many milliseconds (#640)', async () => {
    const storage = createAuthStorage(memoryStore());

    await storage.set('session-token', 'session', 2);

    jest.advanceTimersByTime(1_999);
    await expect(storage.get('session-token')).resolves.toBe('session');

    jest.advanceTimersByTime(2);
    await expect(storage.get('session-token')).resolves.toBeUndefined();
  });

  it('keeps better-auth keys under the auth_ prefix, where the shared cache kept them (#640)', async () => {
    const store = memoryStore();
    const storage = createAuthStorage(store);

    await storage.set('session-token', 'session', 60);

    await expect(store.get('auth_session-token')).resolves.toBe('session');
  });

  it('writes nothing for an entry that has no time left, rather than keeping it forever (#640)', async () => {
    // better-auth computes a TTL from an expiry and floors it, so an entry in
    // its last second arrives with 0. Keyv reads 0 as "no expiry".
    const store = memoryStore();
    const storage = createAuthStorage(store);

    await storage.set('expiring', 'session', 0);
    await storage.set('expired', 'session', -5);

    await expect(store.get('auth_expiring')).resolves.toBeUndefined();
    await expect(store.get('auth_expired')).resolves.toBeUndefined();
  });

  it('deletes an entry (#487)', async () => {
    const storage = createAuthStorage(memoryStore());
    await storage.set('session-token', 'session', 60);

    await storage.delete('session-token');

    await expect(storage.get('session-token')).resolves.toBeUndefined();
  });

  it('raises a failed delete, so a sign-out can tell the session was not revoked (#487)', async () => {
    const store = memoryStore();
    const storage = createAuthStorage(store);
    jest.spyOn(store.store, 'delete').mockImplementation(() => {
      throw new Error('Connection is closed.');
    });

    await expect(storage.delete('session-token')).rejects.toThrow('Connection is closed.');
  });

  it('refuses a store that would pass a failed call off as success (#640)', () => {
    // Keyv 6 resolves a failed call with a fallback once anything listens.
    const store = new Keyv();
    store.on('error', () => undefined);

    expect(() => createAuthStorage(store)).toThrow(/no error listener/);
  });
});

describe('createRedisAuthStorage', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-10-20T12:00:00Z') }));
  afterEach(() => jest.useRealTimers());

  /**
   * Stands in for the shared cache client and records the commands it is
   * given. A GETDEL returns what a SET wrote, as Redis does until the key's
   * PX runs out.
   */
  function recordingClient({
    evalResult = 1,
    evalError,
    getdelError,
    getError,
    setError,
    unlinkError,
  }: {
    evalError?: Error;
    evalResult?: number;
    getdelError?: Error;
    getError?: Error;
    setError?: Error;
    unlinkError?: Error;
  } = {}) {
    const commands: unknown[][] = [];
    const values = new Map<unknown, unknown>();
    const client = Object.assign(new EventEmitter(), {
      options: { family: 4 },
      async get(key: string) {
        commands.push(['get', key]);
        if (getError) {
          throw getError;
        }

        return values.get(key) ?? null;
      },
      async set(...args: unknown[]) {
        commands.push(['set', ...args]);
        if (setError) {
          throw setError;
        }

        values.set(args[0], args[1]);
        return 'OK';
      },
      async unlink(key: string) {
        commands.push(['unlink', key]);
        if (unlinkError) {
          throw unlinkError;
        }

        return values.delete(key) ? 1 : 0;
      },
      async eval(...args: unknown[]) {
        commands.push(['eval', ...args]);
        if (evalError) {
          throw evalError;
        }

        return evalResult;
      },
      async getdel(key: string) {
        commands.push(['getdel', key]);
        if (getdelError) {
          throw getdelError;
        }

        const value = values.get(key) ?? null;
        values.delete(key);
        return value;
      },
    });

    return { client: client as unknown as Redis, commands, values };
  }

  it('writes a session where it always lived in Redis, with a PTTL of its full life (#640)', async () => {
    const now = new Date('2026-11-26T12:00:00Z').getTime();
    jest.useFakeTimers({ now });
    const { client, commands } = recordingClient();

    await createRedisAuthStorage(client).set('session-token', 'session', 604_800);

    // Seven days on, in the epoch milliseconds Redis's PXAT takes: Keyv 6
    // hands the adapter an absolute expiry. The value is Keyv's serialized
    // envelope around 'session'.
    expect(commands).toEqual([
      [
        'set',
        'namespace:api:cache:auth_session-token',
        expect.stringContaining('"session"'),
        'PXAT',
        now + 604_800_000,
      ],
    ]);
    jest.useRealTimers();
  });

  it('counts a request in one EVAL on the key get reads, expiring it after the window in milliseconds (#832)', async () => {
    const { client, commands } = recordingClient({ evalResult: 4 });

    await expect(createRedisAuthStorage(client).increment('198.51.100.4/sign-in/email', 10)).resolves.toBe(4);

    expect(commands).toEqual([
      [
        'eval',
        expect.stringMatching(/INCR[\s\S]*PTTL[\s\S]*== -1[\s\S]*PEXPIRE/),
        1,
        'namespace:api:cache:auth_198.51.100.4/sign-in/email',
        10_000,
      ],
    ]);
  });

  it("sets the expiry without PEXPIRE's NX option, which needs Redis 7.0 and fails on KeyDB 6.3 (#462)", async () => {
    const { client, commands } = recordingClient();

    await createRedisAuthStorage(client).increment('198.51.100.4/sign-in/email', 10);

    expect(commands[0][1]).not.toMatch(/'NX'/);
  });

  it('rounds a window that is not whole milliseconds up, as PEXPIRE takes whole ones (#832)', async () => {
    const { client, commands } = recordingClient();

    await createRedisAuthStorage(client).increment('198.51.100.4/sign-in/email', 1.0005);

    expect(commands[0].at(-1)).toBe(1001);
  });

  it('raises a failed count, so the limiter refuses rather than lets the request through (#832)', async () => {
    const { client } = recordingClient({ evalError: new Error('Connection is closed.') });

    await expect(createRedisAuthStorage(client).increment('198.51.100.4/sign-in/email', 10)).rejects.toThrow(
      'Connection is closed.',
    );
  });

  it('takes a value in one GETDEL on the key set wrote, unwrapped as get returns it (#888)', async () => {
    const { client, commands } = recordingClient();
    const storage = createRedisAuthStorage(client);
    await storage.set('verification:abc', '{"value":"u1"}', 60);

    await expect(storage.getAndDelete('verification:abc')).resolves.toBe('{"value":"u1"}');

    expect(commands.slice(1)).toEqual([['getdel', 'namespace:api:cache:auth_verification:abc']]);
  });

  it('reads a value past its expiry as missing, as get does (#888)', async () => {
    // Redis can hand back a key a moment after the expiry Keyv wrote into its
    // envelope, and Keyv's get reads such a key as missing.
    const { client } = recordingClient();
    const storage = createRedisAuthStorage(client);
    await storage.set('verification:abc', '{"value":"u1"}', 60);

    jest.advanceTimersByTime(61_000);

    await expect(storage.getAndDelete('verification:abc')).resolves.toBeUndefined();
  });

  it('reads an absent key as missing (#888)', async () => {
    const { client } = recordingClient();

    await expect(createRedisAuthStorage(client).getAndDelete('verification:abc')).resolves.toBeUndefined();
  });

  it('raises a failed GETDEL, so an outage never reads as a value already used (#888)', async () => {
    const { client } = recordingClient({ getdelError: new Error('Connection is closed.') });

    await expect(createRedisAuthStorage(client).getAndDelete('verification:abc')).rejects.toThrow(
      'Connection is closed.',
    );
  });

  /**
   * A failed call is noted in the request's record, so the handler on
   * `/api/auth/*` can answer it 503 even where better-auth catches the error
   * and answers a 500 of its own. The original error is rethrown unchanged.
   */
  describe('a failed call (#894)', () => {
    type FailingCommand = 'getError' | 'setError' | 'unlinkError' | 'evalError' | 'getdelError';

    it.each<[string, FailingCommand, (storage: CompleteAuthStorage) => unknown]>([
      ['get', 'getError', (storage) => storage.get('session-token')],
      ['set', 'setError', (storage) => storage.set('session-token', 'session', 60)],
      ['delete', 'getdelError', (storage) => storage.delete('session-token')],
      ['increment', 'evalError', (storage) => storage.increment('198.51.100.4/sign-in/email', 10)],
      ['getAndDelete', 'getdelError', (storage) => storage.getAndDelete('verification:abc')],
    ])('notes a failed %s in the request and rethrows the original error (#894)', async (_, command, call) => {
      const error = new Error('Connection is closed.');
      const { client } = recordingClient({ [command]: error });
      const storage = createRedisAuthStorage(client);
      const record: StorageFailureRecord = { databaseUnavailable: false, failed: false };

      await expect(withStorageFailureRecord(record, async () => call(storage))).rejects.toBe(error);

      expect(record.failed).toBe(true);
    });

    it('notes nothing when the call succeeds (#894)', async () => {
      const { client } = recordingClient();
      const storage = createRedisAuthStorage(client);
      const record: StorageFailureRecord = { databaseUnavailable: false, failed: false };

      await withStorageFailureRecord(record, async () => storage.get('session-token'));

      expect(record.failed).toBe(false);
    });

    it.each<[string, (storage: CompleteAuthStorage) => unknown]>([
      ['get', (storage) => storage.get('session-token')],
      ['getAndDelete', (storage) => storage.getAndDelete('session-token')],
    ])('reads a value that is not JSON as no value from %s, and notes no failure (#894)', async (_, call) => {
      // A failed parse is not an unreachable Redis: noted, it would be
      // answered 503 "try again" for as long as the value lives, and a
      // value GETDEL has taken can never be read again.
      const { client, values } = recordingClient();
      values.set('namespace:api:cache:auth_session-token', 'not json');
      const storage = createRedisAuthStorage(client);
      const record: StorageFailureRecord = { databaseUnavailable: false, failed: false };

      await expect(withStorageFailureRecord(record, async () => call(storage))).resolves.toBeUndefined();

      expect(record.failed).toBe(false);
    });

    it("rethrows a failure outside a request unchanged, as AuthService's session read needs (#894)", async () => {
      const error = new Error('Connection is closed.');
      const { client } = recordingClient({ getError: error });

      await expect(createRedisAuthStorage(client).get('session-token')).rejects.toBe(error);
    });
  });
});

describe('createRedisAuthStorage session endings (#1535)', () => {
  /**
   * A client that keeps what `set` wrote and answers `GETDEL` as Redis does,
   * rejecting either when asked to.
   */
  function client({ getdelError, setError }: { getdelError?: Error; setError?: Error } = {}) {
    const commands: unknown[][] = [];
    const values = new Map<unknown, unknown>();
    const redis = Object.assign(new EventEmitter(), {
      options: { family: 4 },
      async set(...args: unknown[]) {
        commands.push(['set', ...args]);
        if (setError) {
          throw setError;
        }

        values.set(args[0], args[1]);
        return 'OK';
      },
      async getdel(key: string) {
        commands.push(['getdel', key]);
        if (getdelError) {
          throw getdelError;
        }

        const value = values.get(key) ?? null;
        values.delete(key);
        return value;
      },
    });

    return { redis: redis as unknown as Redis, commands, values };
  }

  const session = JSON.stringify({
    session: { id: 's1', userId: 'u1', token: 'tok' },
    user: { id: 'u1', email: 'a@example.com' },
  });

  function setup(options: { getdelError?: Error; setError?: Error } = {}) {
    const onSessionEnded = jest.fn<void, [SessionEnding]>();
    const { redis, commands, values } = client(options);

    return { onSessionEnded, commands, values, storage: createRedisAuthStorage(redis, onSessionEnded) };
  }

  describe('delete', () => {
    it("takes the session in one GETDEL and reports its end by the session's id and user (#1535)", async () => {
      const { storage, onSessionEnded, commands } = setup();
      await storage.set('tok', session, 60);

      await storage.delete('tok');

      expect(commands.at(-1)).toEqual(['getdel', 'namespace:api:cache:auth_tok']);
      expect(onSessionEnded).toHaveBeenCalledTimes(1);
      expect(onSessionEnded).toHaveBeenCalledWith({ kind: 'session', sessionId: 's1', userId: 'u1' });
    });

    it('carries no token in what it reports (#1535)', async () => {
      const { storage, onSessionEnded } = setup();
      await storage.set('tok', session, 60);

      await storage.delete('tok');

      expect(JSON.stringify(onSessionEnded.mock.calls)).not.toContain('tok');
    });

    it.each<[string, string, string]>([
      ["a user's list of sessions", 'active-sessions-u1', JSON.stringify([{ token: 'tok', expiresAt: 1 }])],
      ['a verification value', 'verification:abc', '{"value":"u1"}'],
      ['a value without a session', 'other', JSON.stringify({ user: { id: 'u1' } })],
      ['a session without a string id', 'other', JSON.stringify({ session: { id: 1, userId: 'u1' } })],
      ['a session without a string user', 'other', JSON.stringify({ session: { id: 's1' } })],
      ['a session with an empty id', 'other', JSON.stringify({ session: { id: '', userId: 'u1' } })],
      ['a session with an empty user', 'other', JSON.stringify({ session: { id: 's1', userId: '' } })],
      ['a value that is not JSON', 'other', 'not json'],
    ])('reports nothing for %s (#1535)', async (_, key, value) => {
      const { storage, onSessionEnded } = setup();
      await storage.set(key, value, 60);

      await expect(storage.delete(key)).resolves.toBeUndefined();

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('reports nothing for a key that is not there (#1535)', async () => {
      const { storage, onSessionEnded } = setup();

      await storage.delete('missing');

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('reports nothing for an envelope it cannot parse (#1535)', async () => {
      const { storage, onSessionEnded, values } = setup();
      values.set('namespace:api:cache:auth_tok', '{{{');

      await expect(storage.delete('tok')).resolves.toBeUndefined();

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('notes a failed GETDEL, rethrows it and reports nothing (#1535)', async () => {
      const error = new Error('Connection is closed.');
      const { storage, onSessionEnded } = setup({ getdelError: error });
      const record: StorageFailureRecord = { databaseUnavailable: false, failed: false };

      await expect(withStorageFailureRecord(record, async () => storage.delete('tok'))).rejects.toBe(error);

      expect(record.failed).toBe(true);
      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('does not fail the delete when the listener throws (#1535)', async () => {
      const { storage, onSessionEnded } = setup();
      onSessionEnded.mockImplementation(() => {
        throw new Error('listener failed');
      });
      await storage.set('tok', session, 60);

      await expect(storage.delete('tok')).resolves.toBeUndefined();

      expect(onSessionEnded).toHaveBeenCalledTimes(1);
    });

    it('deletes without a listener (#1535)', async () => {
      const { redis } = client();
      const storage = createRedisAuthStorage(redis);
      await storage.set('tok', session, 60);

      await expect(storage.delete('tok')).resolves.toBeUndefined();
    });
  });

  describe('set', () => {
    it("reports a user's sessions ended before the time the key holds, after the write (#1535)", async () => {
      const now = new Date('2026-12-14T12:00:00Z').getTime();
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const { storage, onSessionEnded, commands } = setup();

      await storage.set('revoked-sessions-before-u1', '1765700000000', 86_400);
      jest.mocked(Date.now).mockRestore();

      expect(commands[0]).toEqual([
        'set',
        'namespace:api:cache:auth_revoked-sessions-before-u1',
        expect.any(String),
        'PXAT',
        now + 86_400_000,
      ]);
      expect(onSessionEnded).toHaveBeenCalledTimes(1);
      expect(onSessionEnded).toHaveBeenCalledWith({ kind: 'user', userId: 'u1', revokedBefore: 1765700000000 });
    });

    it('reports nothing when the write fails, and rethrows it (#1535)', async () => {
      const error = new Error('Connection is closed.');
      const { storage, onSessionEnded } = setup({ setError: error });

      await expect(storage.set('revoked-sessions-before-u1', '1765700000000', 86_400)).rejects.toBe(error);

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('reports nothing when a TTL with no time left writes nothing (#1535)', async () => {
      const { storage, onSessionEnded, commands } = setup();

      await storage.set('revoked-sessions-before-u1', '1765700000000', 0);

      expect(commands).toEqual([]);
      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it.each(['not a number', '', 'NaN', 'Infinity'])('reports nothing for the value %j (#1535)', async (value) => {
      const { storage, onSessionEnded } = setup();

      await storage.set('revoked-sessions-before-u1', value, 86_400);

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('reports nothing for any other key (#1535)', async () => {
      const { storage, onSessionEnded } = setup();

      await storage.set('tok', session, 60);
      await storage.set('active-sessions-u1', '[]', 60);
      await storage.set('verification:abc', '1765700000000', 60);

      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    it('does not fail the write when the listener throws (#1535)', async () => {
      const { storage, onSessionEnded, commands } = setup();
      onSessionEnded.mockImplementation(() => {
        throw new Error('listener failed');
      });

      await expect(storage.set('revoked-sessions-before-u1', '1765700000000', 86_400)).resolves.toBeUndefined();

      expect(commands).toHaveLength(1);
      expect(onSessionEnded).toHaveBeenCalledTimes(1);
    });
  });
});
