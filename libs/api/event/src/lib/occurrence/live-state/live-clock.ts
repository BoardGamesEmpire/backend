import type { Prisma } from '@bge/database';

/**
 * What a date's live state is worked out against (#1747): the time of the read
 * and the hours a live date runs on its own, from the server setting. Reading
 * both once per request keeps every date in one response on the same clock.
 */
export type LiveClock = {
  readonly autoEndHours: number;
  readonly now: Date;
};

/**
 * The hours a live date runs on its own when the server has no settings row
 * yet (#1747). Once the row exists its `liveDateAutoEndHours` decides, with the
 * same default.
 */
export const DEFAULT_LIVE_DATE_AUTO_END_HOURS = 12;

/**
 * Reads the {@link LiveClock} for one request (#1747). It takes a transaction
 * client too, so a write can work out a date's state on the clock it decides
 * under. The setting is read on every call and never cached, so an admin's
 * change applies to the next read, including dates that are live right now.
 */
export async function readLiveClock(
  client: Pick<Prisma.TransactionClient, 'systemSetting'>,
  now: Date = new Date(),
): Promise<LiveClock> {
  const settings = await client.systemSetting.findFirst({ select: { liveDateAutoEndHours: true } });

  return { autoEndHours: settings?.liveDateAutoEndHours ?? DEFAULT_LIVE_DATE_AUTO_END_HOURS, now };
}
