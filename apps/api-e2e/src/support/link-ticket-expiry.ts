import { createHash } from 'node:crypto';
import { apiCacheKey } from './api-cache';
import { connectToHarnessRedis, requireDisposableRedis } from './redis-reset';

/**
 * The Redis key a link ticket is stored under (#1049): better-auth's
 * `verification:<identifier>` behind the auth storage's `auth_` prefix, in
 * the api's cache. The identifier is the link ticket's hash, as
 * `app-sign-in-store.ts` writes it.
 */
function storedLinkTicketKey(linkTicket: string): string {
  const hash = createHash('sha256').update(linkTicket).digest('hex');

  return apiCacheKey(`auth_verification:app-link-ticket:${hash}`);
}

/**
 * Makes the stored link ticket one that expired a minute ago, by rewriting the
 * `expiresAt` it is stored with (#1049). Its Redis time to live is kept, so
 * the record is still there to be read, and only better-auth's own expiry
 * check can refuse it.
 *
 * An exception to the black-box rule, as `ageStoredSession` is: a link ticket
 * lives two minutes, and no route makes one older. The record is Keyv's
 * envelope, `{ value, expires }`, whose `value` is the JSON better-auth wrote.
 * A record of any other shape throws, so a change in how link tickets are
 * stored fails here rather than passing for an expired one.
 *
 * Refused on a Redis the harness didn't provision.
 */
export async function expireStoredLinkTicket(linkTicket: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  requireDisposableRedis('expire a stored link ticket', env);

  const key = storedLinkTicketKey(linkTicket);
  const client = connectToHarnessRedis(env);

  try {
    const raw = await client.get(key);
    const ttlMs = await client.pttl(key);
    if (raw === null || ttlMs <= 0) {
      throw new Error(`No link ticket with a time to live is stored under ${key} (PTTL ${ttlMs})`);
    }

    const envelope: unknown = JSON.parse(raw);
    if (
      typeof envelope !== 'object' ||
      envelope === null ||
      !('value' in envelope) ||
      typeof envelope.value !== 'string'
    ) {
      throw new Error(`The value under ${key} is not a Keyv envelope: ${raw}`);
    }

    const stored: unknown = JSON.parse(envelope.value);
    if (typeof stored !== 'object' || stored === null || !('expiresAt' in stored)) {
      throw new Error(`The value under ${key} is not a verification value as better-auth stores one: ${raw}`);
    }

    const expired = Object.assign({}, stored, { expiresAt: new Date(Date.now() - 60_000).toISOString() });
    await client.set(key, JSON.stringify({ ...envelope, value: JSON.stringify(expired) }), 'PX', ttlMs);
  } finally {
    await client.quit();
  }
}
