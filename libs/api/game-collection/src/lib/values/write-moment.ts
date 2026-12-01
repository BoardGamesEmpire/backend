/**
 * The moment of one write of a collection entry (#1592). The two are the same
 * instant unless the entry's last stamp is at or ahead of the clock.
 */
export interface WriteMoment {
  /**
   * The clock, read under the entry's lock: what "today", "the future" and "a
   * lineup still ahead" are judged by. It never follows a stamp that runs
   * ahead, so a clock that was wrong once dates nothing after it is corrected.
   */
  now: Date;

  /**
   * What the write stamps its rows with, such as `lastUpdated`, `removedAt`
   * and `editedByUserAt`: later than the entry's last stamp, so the entry's
   * writes are ordered by it. It may run ahead of the clock, so it dates
   * nothing.
   */
  stamp: Date;
}

/**
 * Reads the clock, and the stamp a write of an entry last stamped at
 * `lastUpdated` takes: the clock, or one millisecond after that stamp when
 * the clock hasn't passed it. Every write of an entry after the insert stamps
 * `lastUpdated` under its lock, so no two writes of one entry share a stamp:
 * a copy whose `removedAt` is the entry's `deletedAt` was removed with it
 * (#1592).
 *
 * The caller's duty: call it once the entry's lock is held, with the
 * `lastUpdated` the lock read, so a write that waited on the lock is stamped
 * and dated after the wait. Called before the wait, or with a stamp read
 * before it, it may answer the stamp of the write it waited for, or an older
 * one. A new entry has no stamp to read, and passes null.
 */
export function writeMoment(lastUpdated: Date | null): WriteMoment {
  const now = new Date();
  const stamp = lastUpdated === null ? now : new Date(Math.max(now.getTime(), lastUpdated.getTime() + 1));

  return { now, stamp };
}
