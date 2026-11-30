/**
 * The moment a write stamps its entry with: now, or one millisecond after
 * the entry's last stamp when the clock hasn't passed it. Every write of an
 * entry after the insert stamps `lastUpdated` under its lock, so no two writes
 * of one entry share a stamp: a copy whose `removedAt` is the entry's
 * `deletedAt` was removed with it (#1592).
 *
 * The caller's duty: call it once the entry's lock is held, with the
 * `lastUpdated` the lock read, so a write that waited on the lock is dated
 * after the wait. Called before the wait, or with a stamp read before it, it
 * may answer the stamp of the write it waited for, or an older one. A new
 * entry has no stamp to read, and passes null.
 */
export function nextStamp(lastUpdated: Date | null): Date {
  const now = Date.now();

  return new Date(lastUpdated === null ? now : Math.max(now, lastUpdated.getTime() + 1));
}
