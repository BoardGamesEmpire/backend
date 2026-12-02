import { PluginActivityResolution } from '@bge/database';
import { bucketStart, PLUGIN_ACTIVITY_RETENTION_MS, resolutionFor, retentionCutoff } from './plugin-activity.buckets';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('plugin activity buckets (#67)', () => {
  const at = new Date('2026-12-01T13:47:22.512Z');

  it('aligns a minute bucket to :00.000', () => {
    expect(bucketStart(at, PluginActivityResolution.Minute).toISOString()).toBe('2026-12-01T13:47:00.000Z');
  });

  it('aligns an hour bucket to the top of the hour', () => {
    expect(bucketStart(at, PluginActivityResolution.Hour).toISOString()).toBe('2026-12-01T13:00:00.000Z');
  });

  it('aligns a day bucket to midnight UTC', () => {
    expect(bucketStart(at, PluginActivityResolution.Day).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('keeps retention at 24 hours, 30 days and 365 days', () => {
    expect(PLUGIN_ACTIVITY_RETENTION_MS).toEqual({
      [PluginActivityResolution.Minute]: DAY,
      [PluginActivityResolution.Hour]: 30 * DAY,
      [PluginActivityResolution.Day]: 365 * DAY,
    });
  });

  it.each([
    [23 * HOUR, PluginActivityResolution.Minute],
    [25 * HOUR, PluginActivityResolution.Hour],
    [31 * DAY, PluginActivityResolution.Day],
  ])('picks the resolution for a start %d ms back', (age, expected) => {
    const now = new Date('2026-12-01T12:00:00.000Z');

    expect(resolutionFor(new Date(now.getTime() - age), now)).toBe(expected);
  });

  it.each([
    [DAY, PluginActivityResolution.Minute],
    [DAY + 1, PluginActivityResolution.Hour],
    [30 * DAY, PluginActivityResolution.Hour],
    [30 * DAY + 1, PluginActivityResolution.Day],
  ])('keeps the retention boundary inclusive at %d ms back', (age, expected) => {
    const now = new Date('2026-12-01T12:00:00.000Z');

    expect(resolutionFor(new Date(now.getTime() - age), now)).toBe(expected);
  });

  // The cutoff is the start of the bucket holding now − retention, so a bucket
  // partly inside the window stays and only wholly older ones go (#67).
  it.each([
    [PluginActivityResolution.Minute, '2026-11-30T13:47:00.000Z'],
    [PluginActivityResolution.Hour, '2026-11-01T13:00:00.000Z'],
    [PluginActivityResolution.Day, '2025-12-01T00:00:00.000Z'],
  ])('cuts %s buckets off at the start of the bucket holding now minus its retention (#67)', (resolution, cutoff) => {
    expect(retentionCutoff(resolution, at).toISOString()).toBe(cutoff);
  });

  it('keeps the last millisecond of a day in that day', () => {
    expect(bucketStart(new Date('2026-12-01T23:59:59.999Z'), PluginActivityResolution.Day).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });
});
