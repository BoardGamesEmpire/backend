import { PluginActivityResolution } from '@bge/database';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const BUCKET_WIDTH_MS: Readonly<Record<PluginActivityResolution, number>> = {
  [PluginActivityResolution.Minute]: MINUTE_MS,
  [PluginActivityResolution.Hour]: HOUR_MS,
  [PluginActivityResolution.Day]: DAY_MS,
};

/**
 * How long each resolution is kept (#67): minute buckets 24 hours, hour
 * buckets 30 days, day buckets 365 days. Fixed constants, not settings: a
 * finer bucket is only worth its rows while a reader can still ask for it.
 * The one place the figures live: the sweep, the recorder and whatever reads
 * activity back take them from here.
 */
export const PLUGIN_ACTIVITY_RETENTION_MS: Readonly<Record<PluginActivityResolution, number>> = {
  [PluginActivityResolution.Minute]: DAY_MS,
  [PluginActivityResolution.Hour]: 30 * DAY_MS,
  [PluginActivityResolution.Day]: 365 * DAY_MS,
};

/**
 * The start of the UTC-aligned bucket holding `at`. Epoch milliseconds are
 * UTC, so flooring to the bucket width aligns minutes, hours and days.
 */
export function bucketStart(at: Date, resolution: PluginActivityResolution): Date {
  const width = BUCKET_WIDTH_MS[resolution];

  return new Date(Math.floor(at.getTime() / width) * width);
}

/**
 * The start of the oldest bucket a resolution keeps at `now` (#67). A bucket
 * that starts before it ended before the retention window, so the retention
 * sweep deletes it and the recorder drops a held delta for it.
 *
 * Aligned to its bucket boundary rather than a plain `now − retention`: only
 * buckets wholly outside the window go, so a read at the edge of a window (a
 * 365-day Day read at noon, say) still finds its oldest bucket.
 */
export function retentionCutoff(resolution: PluginActivityResolution, now: Date): Date {
  return bucketStart(new Date(now.getTime() - PLUGIN_ACTIVITY_RETENTION_MS[resolution]), resolution);
}

/**
 * The finest resolution that still holds data back to `from`, so a reader
 * never asks a bucket size for a period it has already pruned.
 */
export function resolutionFor(from: Date, now: Date): PluginActivityResolution {
  const age = now.getTime() - from.getTime();

  if (age <= PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Minute]) {
    return PluginActivityResolution.Minute;
  }

  if (age <= PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Hour]) {
    return PluginActivityResolution.Hour;
  }

  return PluginActivityResolution.Day;
}
