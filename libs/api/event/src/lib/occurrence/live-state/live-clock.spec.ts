import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, schemaColumnDefaults } from '@bge/testing';
import {
  DEFAULT_LIVE_DATE_AUTO_END_HOURS,
  DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
  LIVE_CLOCK_SETTING_SELECT,
  readLiveClock,
  toLiveClock,
} from './live-clock';

describe('readLiveClock (#1747)', () => {
  const now = new Date('2026-12-12T20:00:00.000Z');
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  // Both hours come from one read of the settings row, so a write that judges
  // a check-in reads the setting once (#1747, #1748).
  it('reads the hours a live date runs on its own, and how early an attendee checks themselves in, from one read of the server settings (#1747, #1748)', async () => {
    db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 3, selfCheckInHoursBeforeStart: 5 } as never);

    await expect(readLiveClock(db as never, now)).resolves.toEqual({
      autoEndHours: 3,
      selfCheckInHoursBeforeStart: 5,
      now,
    });

    expect(db.systemSetting.findFirst).toHaveBeenCalledTimes(1);
    expect(db.systemSetting.findFirst).toHaveBeenCalledWith({
      select: { liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true },
    });
  });

  it('falls back to the default hours when no settings row exists yet (#1747, #1748)', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);

    await expect(readLiveClock(db as never, now)).resolves.toEqual({
      autoEndHours: DEFAULT_LIVE_DATE_AUTO_END_HOURS,
      selfCheckInHoursBeforeStart: DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
      now,
    });
  });

  // The fallback stands in for the row's column default, so it is pinned to
  // the schema: a schema change that moves the default fails here rather than
  // leaving the copy behind (#1747, #1544).
  it("falls back to the settings column's schema default (#1747)", () => {
    expect(DEFAULT_LIVE_DATE_AUTO_END_HOURS).toBe(schemaColumnDefaults('SystemSetting').liveDateAutoEndHours);
  });

  it("falls back to the self check-in column's schema default (#1748)", () => {
    expect(DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START).toBe(
      schemaColumnDefaults('SystemSetting').selfCheckInHoursBeforeStart,
    );
  });

  it('reads the clock when no time is passed in (#1747)', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);
    const before = Date.now();

    const clock = await readLiveClock(db as never);

    expect(clock.now.getTime()).toBeGreaterThanOrEqual(before);
    expect(clock.now.getTime()).toBeLessThanOrEqual(Date.now());
  });

  // A batch read can't call readLiveClock, which is async, so it puts this
  // select in the batch and builds the clock with toLiveClock. Both forms go
  // through the same select and fallback (#1747).
  it('reads the setting through the select a batch read uses (#1747)', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);

    await readLiveClock(db as never, now);

    expect(LIVE_CLOCK_SETTING_SELECT).toEqual({ liveDateAutoEndHours: true, selfCheckInHoursBeforeStart: true });
    expect(db.systemSetting.findFirst).toHaveBeenCalledWith({ select: LIVE_CLOCK_SETTING_SELECT });
  });
});

describe('toLiveClock (#1747)', () => {
  const now = new Date('2026-12-12T20:00:00.000Z');

  it('takes the hours from the settings row (#1747, #1748)', () => {
    expect(toLiveClock({ liveDateAutoEndHours: 3, selfCheckInHoursBeforeStart: 0 }, now)).toEqual({
      autoEndHours: 3,
      selfCheckInHoursBeforeStart: 0,
      now,
    });
  });

  it('falls back to the default hours when no settings row exists yet (#1747, #1748)', () => {
    expect(toLiveClock(null, now)).toEqual({
      autoEndHours: DEFAULT_LIVE_DATE_AUTO_END_HOURS,
      selfCheckInHoursBeforeStart: DEFAULT_SELF_CHECK_IN_HOURS_BEFORE_START,
      now,
    });
  });
});
