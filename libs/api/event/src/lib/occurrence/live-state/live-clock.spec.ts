import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { DEFAULT_LIVE_DATE_AUTO_END_HOURS, readLiveClock } from './live-clock';

describe('readLiveClock (#1747)', () => {
  const now = new Date('2026-12-12T20:00:00.000Z');
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  it('reads the hours a live date runs on its own from the server setting (#1747)', async () => {
    db.systemSetting.findFirst.mockResolvedValue({ liveDateAutoEndHours: 3 } as never);

    await expect(readLiveClock(db as never, now)).resolves.toEqual({ autoEndHours: 3, now });

    expect(db.systemSetting.findFirst).toHaveBeenCalledWith({ select: { liveDateAutoEndHours: true } });
  });

  it('falls back to 12 hours when no settings row exists yet (#1747)', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);

    await expect(readLiveClock(db as never, now)).resolves.toEqual({ autoEndHours: 12, now });
    expect(DEFAULT_LIVE_DATE_AUTO_END_HOURS).toBe(12);
  });

  it('reads the clock when no time is passed in (#1747)', async () => {
    db.systemSetting.findFirst.mockResolvedValue(null);
    const before = Date.now();

    const clock = await readLiveClock(db as never);

    expect(clock.now.getTime()).toBeGreaterThanOrEqual(before);
    expect(clock.now.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
