import type { Prisma, SystemSetting } from '@bge/database';

/**
 * What a date's live state is worked out against (#1747): the time of the read
 * and the hours a live date runs on its own, from the server setting, with
 * how long before a date starts an attendee's own check-in may make it live
 * (#1748), from the setting beside it. Reading them once per request keeps
 * every date in one response on the same clock.
 */
export type LiveClock = {
  readonly autoEndHours: number;
  readonly now: Date;
  readonly selfCheckInHoursBeforeStart: number;
};

/**
 * The hours a live date runs on its own when the server has no settings row
 * yet (#1747). Once the row exists its `liveDateAutoEndHours` decides, with the
 * same default.
 */
export const DEFAULT_LIVE_DATE_AUTO_END_HOURS = 12;

/**
 * How long before a date starts an attendee can check themselves in to it,
 * while nobody has opened it, when the server has no settings row yet
 * (#1748). Once the row exists its `selfCheckInHoursBeforeStart` decides,
 * with the same default.
 */
export const DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START = 2;

/**
 * The settings columns the {@link LiveClock} is built from (#1747, #1748). A
 * batch `$transaction([...])` takes only Prisma's own queries, so a batch read
 * can't call {@link readLiveClock}: it puts `systemSetting.findFirst({ select:
 * LIVE_CLOCK_SETTING_SELECT })` in its batch, beside the dates it reads, and
 * builds the clock with {@link toLiveClock}.
 */
export const LIVE_CLOCK_SETTING_SELECT = { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true } as const;

/**
 * The {@link LiveClock} at `now`, from the settings row read with
 * {@link LIVE_CLOCK_SETTING_SELECT} (#1747). When the server has no settings
 * row yet, the hours are {@link DEFAULT_LIVE_DATE_AUTO_END_HOURS} and
 * {@link DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START}.
 */
export function toLiveClock(
  settings: Pick<SystemSetting, keyof typeof LIVE_CLOCK_SETTING_SELECT> | null | undefined,
  now: Date,
): LiveClock {
  return {
    autoEndHours: settings?.liveDateAutoEndHours ?? DEFAULT_LIVE_DATE_AUTO_END_HOURS,
    now,
    selfCheckInHoursBeforeStart: settings?.selfCheckInHoursBeforeStart ?? DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
  };
}

/**
 * Reads the {@link LiveClock} for one request (#1747). It takes a transaction
 * client too, so a write can work out a date's state on the clock it decides
 * under. The setting is read on every call and never cached, so an admin's
 * change applies to the next read, including dates that are live right now.
 *
 * Which `now` to pass is one rule for every caller (#1747). A read passes the
 * time it began. A write that only judges a date, refusing one that has ended,
 * passes its `initiatedAt`, the time the request began. A write that stamps a
 * date's live state, such as `openedAt` or `endedAt`, or its status, such as
 * a cancel's `cancelledAt`, passes the time it took the event's lock, and its
 * domain event carries that time too. A host's open, end and reopen, and a
 * cancel, take turns on that lock, and a check-in's share waits on them
 * (#1748), so each stamp is later than the host's changes it saw: an end
 * never precedes the reopening it ends, a cancel the open it follows, nor a
 * check-in the reopening it follows. The stamp equals the audit entry's time,
 * and the answer agrees with the decision.
 */
export async function readLiveClock(
  client: Pick<Prisma.TransactionClient, 'systemSetting'>,
  now: Date = new Date(),
): Promise<LiveClock> {
  return toLiveClock(await client.systemSetting.findFirst({ select: LIVE_CLOCK_SETTING_SELECT }), now);
}
