import type { Redis } from '@bge/redis';
import { cacheStoreKey, createCacheStore } from '@bge/redis';
import type { BetterAuthOptions } from 'better-auth';
import type Keyv from 'keyv';
import { noteStorageFailure } from './storage-failure-record';

/**
 * What a Keyv store can do of better-auth's `secondaryStorage`: where it keeps
 * sessions, verification values and rate-limit counts. Every TTL it passes is
 * in seconds. Without the one-step count and read-and-delete, which Keyv can't
 * do, it is not enough to give better-auth: see {@link CompleteAuthStorage}.
 */
export type AuthStorage = Omit<NonNullable<BetterAuthOptions['secondaryStorage']>, 'increment' | 'getAndDelete'>;

/**
 * {@link AuthStorage} with the one-step count and read-and-delete, which
 * better-auth 1.7 requires of a storage (#1016). Before, it fell back to a read
 * and then a write, or a read and then a delete, when a storage had neither.
 */
export type CompleteAuthStorage = NonNullable<BetterAuthOptions['secondaryStorage']>;

/**
 * Where better-auth's keys sit in the store. Unchanged from when the shared
 * cache held them, so a key's name in Redis is the same as before (#640).
 */
const KEY_PREFIX = 'auth_';

/**
 * The api's cache namespace, `API_CACHE_NAMESPACE` in the api's
 * `cache.config.ts`, which a lib can't import. Sharing it keeps better-auth's
 * keys where they were (`namespace:api:cache:auth_*`). The api's boot flush
 * removes nothing under it: it removes permission keys, which live under
 * `namespace:permissions:cache:` (#786), so sessions survive a restart.
 */
const STORE_NAMESPACE = 'api:cache';

/**
 * Counts a request against a rate limit and returns the new count (#832). A
 * Lua script, which Redis runs (not Node), so the count and its expiry are one
 * command. Concurrent requests each get a count of their own, and a failed
 * script rejects `EVAL`, where a MULTI's `exec()` would resolve with the error
 * beside its reply. The `PTTL` check sets the expiry only on a count that has
 * none (`PTTL` is -1 only for a key with no expiry, and the key always exists
 * after `INCR`), so a later request in the window doesn't push it out. It is
 * not `PEXPIRE ... NX`: `NX` needs Redis 7.0, and KeyDB 6.3 is a Redis 6 fork
 * that rejects it (#462).
 */
const INCREMENT_SCRIPT = `local count = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count`;

/**
 * The key better-auth writes the time it ended all of a user's sessions under:
 * `revokedBeforeKey` in its `internal-adapter.mjs`. A session created before
 * that time is dead. The prefix is better-auth's, so a change there needs a
 * change here (#1535).
 */
const REVOKED_BEFORE_PREFIX = 'revoked-sessions-before-';

/**
 * What the storage saw of a session's end (#1535). Neither carries a token:
 * the key a session lives under is the token itself.
 *
 * - `session`: one session was deleted, such as a sign-out.
 * - `user`: all of a user's sessions ended at or before `revokedBefore`, in
 *   epoch milliseconds, such as a password change or a ban.
 */
export type SessionEnding =
  | { readonly kind: 'session'; readonly sessionId: string; readonly userId: string }
  | { readonly kind: 'user'; readonly revokedBefore: number; readonly userId: string };

/**
 * better-auth's secondary storage over a Keyv store of its own (#640).
 *
 * - **TTLs are converted.** better-auth gives every TTL in seconds, and Keyv
 *   takes milliseconds. Passed through as they were, sessions lasted 10
 *   minutes instead of 7 days, verification values (such as a reset link's)
 *   1/1000th of their life, and a rate-limit count 10 milliseconds, so the
 *   limiter never tripped.
 * - **An entry with no time left is not written.** better-auth floors a TTL
 *   computed from an expiry, so an entry in its last second arrives with 0,
 *   which Keyv reads as "no expiry". The entry it would replace, if any, is
 *   left on its own TTL. For a session that is under a second; a user's
 *   active-sessions list can keep naming a session deleted in that second,
 *   which is harmless, since better-auth skips a listed session it cannot
 *   find.
 * - **Failures are raised.** The store must have no `error` listener, and one
 *   that has is refused here: Keyv 6 raises a failed call only from a store
 *   nothing listens to (`createCacheStore`'s `throwOnErrors` builds one).
 *   Otherwise Keyv resolves a failed read
 *   as a miss and a failed write or delete as `false`, so better-auth would
 *   issue a cookie for a session it never saved, and a sign-out could not
 *   tell that the session survived (#487). A failed read is an error too, so
 *   with Redis unreachable no session can be read wherever one is checked,
 *   over HTTP or WebSocket, rather than reading as signed out. better-auth's
 *   rate limiter fails first on every `/api/auth` request, counting it ahead
 *   of every hook, rather than letting the request through unlimited. A
 *   failure is also noted in the request's record, so `createAuthRequestHandler`
 *   can answer it 503 even where better-auth catches the error and answers
 *   something of its own (#894). A value that can't be parsed is not a
 *   failure: it reads as no value, so the request isn't refused 503 for as
 *   long as the value lives.
 *
 * Keyv can't count, or read and delete, in one step, and better-auth 1.7
 * requires both of its storage (#1016). So this alone is not a storage to give
 * `authFactory`: {@link createRedisAuthStorage} adds both steps.
 */
export function createAuthStorage(store: Keyv): AuthStorage {
  if (store.listenerCount('error') > 0) {
    throw new Error(
      "better-auth's storage needs a store with no error listener, so a failed Redis call reaches better-auth.",
    );
  }

  return {
    get: async (key) => {
      try {
        return await store.get(`${KEY_PREFIX}${key}`);
      } catch (error) {
        // Keyv reads, then parses outside its own catch, so a value that
        // isn't JSON surfaces here as a SyntaxError. That is no value, not a
        // failed read: a Redis error is never a SyntaxError.
        if (error instanceof SyntaxError) {
          return undefined;
        }

        noteStorageFailure();
        throw error;
      }
    },

    set: noting(async (key, value, ttl) => {
      if (ttl !== undefined && ttl <= 0) {
        return;
      }

      await store.set(`${KEY_PREFIX}${key}`, value, ttl === undefined ? undefined : ttl * 1000);
    }),

    delete: noting(async (key) => {
      await store.delete(`${KEY_PREFIX}${key}`);
    }),
  };
}

/**
 * {@link createAuthStorage} over the shared cache client, the api's Redis
 * connection for caches.
 *
 * - **A rate-limit count is one step** (#832). better-auth 1.7 counts through
 *   `increment` and throws without one. With a read and then a write,
 *   concurrent requests could all read the same count, and all get through.
 *   Counted here, they are counted across every api process sharing the
 *   Redis. A count that fails is raised, as every call here is.
 * - **A single-use value is used in one step** (#888). The api keeps
 *   verification values in this storage, and better-auth 1.7 consumes one
 *   through `getAndDelete`, which it requires, with no lock around it: its
 *   lock, which spans one process only, covers just a value kept in the
 *   database. So single use rests on this step. `GETDEL` gives a value, such
 *   as a reset link's, to exactly one of two api processes using it at once.
 *   It returns what `get` would: the value inside Keyv's envelope, or nothing
 *   once the envelope's expiry has passed or when the value can't be read.
 *   Only the Redis call is noted as a storage failure (#894).
 * - **A session's end is reported** (#1535). better-auth deletes a session by
 *   its token without reading it, so `delete` takes the value with `GETDEL`,
 *   the command `getAndDelete` sends, and reports a value shaped like a
 *   session (`{ session: { id, userId } }`) once it is gone. The shape, not
 *   the key, says it is a session: the key is the token. A write of
 *   better-auth's revoked-before time reports the end of all of a user's
 *   sessions, after the write lands. `onSessionEnded` is called after the
 *   storage call has succeeded, and a throw from it is swallowed, since
 *   better-auth must not see a failed sign-out because a listener failed.
 */
export function createRedisAuthStorage(
  client: Redis,
  onSessionEnded?: (ending: SessionEnding) => void,
): CompleteAuthStorage {
  const store = createCacheStore(client, STORE_NAMESPACE, { throwOnErrors: true });
  const base = createAuthStorage(store);

  function report(ending: SessionEnding | undefined): void {
    if (!ending || !onSessionEnded) {
      return;
    }

    try {
      onSessionEnded(ending);
    } catch {
      // The storage has no logger, and the session is already ended: a
      // listener's failure must not reach better-auth as a failed call.
    }
  }

  return {
    ...base,

    set: async (key, value, ttl) => {
      await base.set(key, value, ttl);

      if (ttl === undefined || ttl > 0) {
        report(revokedBeforeEnding(key, value));
      }
    },

    delete: async (key) => {
      const raw = await noting(() => client.getdel(physicalKey(key)))();
      if (raw === null) {
        return;
      }

      const envelope = await readEnvelope(store, raw);
      report(envelope ? sessionEndingOf(envelope.value) : undefined);
    },

    increment: noting(async (key, ttl) => {
      // Rounded up, because PEXPIRE takes whole milliseconds and a window such
      // as 1.0005 s would fail the script after its INCR.
      return Number(await client.eval(INCREMENT_SCRIPT, 1, physicalKey(key), Math.ceil(ttl * 1000)));
    }),

    getAndDelete: async (key) => {
      const raw = await noting(() => client.getdel(physicalKey(key)))();
      if (raw === null) {
        return undefined;
      }

      const envelope = await readEnvelope(store, raw);
      if (!envelope || (typeof envelope.expires === 'number' && Date.now() > envelope.expires)) {
        return undefined;
      }

      return envelope.value;
    },
  };
}

/** The end of a user's sessions that a write of `value` under `key` states, if it is better-auth's revoked-before time. */
function revokedBeforeEnding(key: string, value: string): SessionEnding | undefined {
  if (!key.startsWith(REVOKED_BEFORE_PREFIX) || key.length === REVOKED_BEFORE_PREFIX.length || value.trim() === '') {
    return undefined;
  }

  const revokedBefore = Number(value);
  if (!Number.isFinite(revokedBefore)) {
    return undefined;
  }

  return { kind: 'user', userId: key.slice(REVOKED_BEFORE_PREFIX.length), revokedBefore };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The session `value` holds, if it is shaped like one: better-auth's
 * `{ session: { id, userId }, user }` as a JSON string. Nothing else counts, so
 * a list of sessions or a verification value ends none.
 */
function sessionEndingOf(value: unknown): SessionEnding | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || !isRecord(parsed.session)) {
    return undefined;
  }

  const { id, userId } = parsed.session;
  if (typeof id !== 'string' || typeof userId !== 'string' || id === '' || userId === '') {
    return undefined;
  }

  return { kind: 'session', sessionId: id, userId };
}

/**
 * The envelope `raw` holds, or nothing when it can't be read. `GETDEL` has
 * already removed it, so it is gone either way: better-auth answers it as an
 * invalid or expired link, as it would a missing one. Noted as a storage
 * failure, it would be answered 503 "try again", which can never succeed.
 */
async function readEnvelope(store: Keyv, raw: string) {
  try {
    return await store.decode<unknown>(raw);
  } catch {
    return undefined;
  }
}

/** The Redis key the store keeps better-auth's `key` under, for a command sent around the store. */
function physicalKey(key: string): string {
  return cacheStoreKey(STORE_NAMESPACE, `${KEY_PREFIX}${key}`);
}

/**
 * `call`, noting a failure in the request's record before the original error
 * is rethrown unchanged (#894). Outside a request it notes nothing.
 */
function noting<A extends unknown[], R>(call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await call(...args);
    } catch (error) {
      noteStorageFailure();
      throw error;
    }
  };
}
