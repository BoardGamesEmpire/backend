import { apiCacheKey } from './api-cache';
import { connectToHarnessRedis, requireDisposableRedis } from './redis-reset';

/**
 * The Redis key better-auth keeps `logicalKey` under: behind its storage's
 * `auth_` prefix (`auth-storage.ts`), in the api's cache.
 */
function authStorageKey(logicalKey: string): string {
  return apiCacheKey(`auth_${logicalKey}`);
}

/**
 * The session token a credential carries, which better-auth names its storage
 * key after: the part before the signature, if the credential is signed
 * (`<token>.<signature>`, possibly URL-encoded).
 */
function sessionTokenOf(credential: string): string {
  return decodeURIComponent(credential).split('.')[0];
}

/**
 * Removes the session `credential` names from Redis, as Redis does when the
 * session's time to live runs out (#1535).
 *
 * An expired session is the one end nothing reports: no route ends it, so the
 * session storage tells no socket. A frame on its socket is then refused by
 * `WsSessionGuard` alone. No route expires a session sooner than its seven
 * days, so the key is removed instead, past the api, as `ageStoredSession`
 * writes past it. Specs assert the refusal over the socket; this only ends
 * the session.
 *
 * Refused on a Redis the harness didn't provision, since an api sharing it
 * would lose the session.
 */
export async function expireStoredSession(credential: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  requireDisposableRedis('expire a stored session', env);

  const key = authStorageKey(sessionTokenOf(credential));
  const client = connectToHarnessRedis(env);

  try {
    if ((await client.del(key)) !== 1) {
      throw new Error(`No session is stored under ${key}`);
    }
  } finally {
    await client.quit();
  }
}

/**
 * Takes the session `credential` names out of the list better-auth keeps of
 * `userId`'s sessions, and leaves the session itself (#1535).
 *
 * When an admin ends all a user's sessions, better-auth writes the user's
 * revoked-before time, then deletes each session on that list. A session left
 * off it is ended by the time alone, so a spec can show that the session
 * storage reports the time, through the real better-auth, rather than only the
 * deletes. Specs assert the close over the socket; this only edits the list.
 *
 * The list is stored as `@keyv/valkey` writes it: Keyv's envelope,
 * `{ value, expires }`, whose `value` is the JSON better-auth wrote, an array
 * of `{ token, expiresAt }`. A list of any other shape, or one without the
 * session, throws, so a change in how better-auth keeps it fails here rather
 * than leaving the session on the list.
 *
 * Refused on a Redis the harness didn't provision, for the reason
 * {@link expireStoredSession} is.
 */
export async function unlistStoredSession(
  userId: string,
  credential: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  requireDisposableRedis("edit a user's list of sessions", env);

  const token = sessionTokenOf(credential);
  const key = authStorageKey(`active-sessions-${userId}`);
  const client = connectToHarnessRedis(env);

  try {
    const raw = await client.get(key);
    const ttlMs = await client.pttl(key);
    if (raw === null || ttlMs <= 0) {
      throw new Error(`No list of sessions with a time to live is stored under ${key} (PTTL ${ttlMs})`);
    }

    const envelope = JSON.parse(raw) as { value?: unknown };
    const listed = typeof envelope.value === 'string' ? (JSON.parse(envelope.value) as unknown) : undefined;
    if (!isSessionList(listed) || !listed.some((entry) => entry.token === token)) {
      throw new Error(`The value under ${key} is not a list of sessions holding this one: ${raw}`);
    }

    const kept = listed.filter((entry) => entry.token !== token);
    await client.set(key, JSON.stringify({ ...envelope, value: JSON.stringify(kept) }), 'PX', ttlMs);
  } finally {
    await client.quit();
  }
}

/** Whether `value` is better-auth's list of a user's sessions. */
function isSessionList(value: unknown): value is { token: string }[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof (entry as { token?: unknown } | null | undefined)?.token === 'string')
  );
}
