import { createHash } from 'node:crypto';
import { bindTemplate, readShippedSql, readShippedValue } from './shipped-sql';

/** Where the quota advisory lock ships. Black-box: its source is read, never imported. */
export const QUOTA_SERVICE = 'libs/common/quota/src/lib/quota.service.ts';

/**
 * The statement `consume()` ships. No `after` anchor: the file holds exactly
 * one raw statement, and the extractor refuses loudly if it grows a second.
 */
export const quotaLockStatement = readShippedSql(QUOTA_SERVICE, ['key'], { matching: /pg_advisory_xact_lock/ });

/** The string the key is hashed from, lifted rather than retyped. */
const keyFormat = readShippedValue(QUOTA_SERVICE, ['resource', 'scope', 'scopeId'], {
  after: 'private advisoryLockKey',
});

/**
 * The key `consume()` locks for one quota's target, as the decimal string `pg`
 * binds: sha1, first eight bytes, big-endian, which is the int8 keyspace
 * `pg_advisory_xact_lock(bigint)` requires.
 *
 * Recomputed here rather than lifted, because it is ordinary TypeScript and
 * not a template. `quota-advisory-lock.spec.ts` pins the digest recipe in the
 * shipped source, which is what keeps the recomputation honest: without it a
 * changed recipe would leave both sides of a barrier agreeing on a key
 * production no longer takes, blocking perfectly and proving nothing.
 */
export function quotaAdvisoryKey(resource: string, scope: string, scopeId: string): string {
  return createHash('sha1')
    .update(bindTemplate(keyFormat, [resource, scope, scopeId]))
    .digest()
    .readBigInt64BE(0)
    .toString();
}
