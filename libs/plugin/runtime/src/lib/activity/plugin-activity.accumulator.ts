import type { PluginActivityCounter, PluginGrantScope } from '@bge/database';
import { PluginActivityResolution } from '@bge/database';
import { bucketStart } from './plugin-activity.buckets';

export interface PluginActivityKey {
  readonly counter: PluginActivityCounter;

  /** The install the counts came from, so counts of two installs never merge (#67). */
  readonly installedAt: Date;

  readonly label: string;
  readonly pluginId: string;

  /** Empty for the Server unit. */
  readonly scopeId: string;

  readonly scopeType: PluginGrantScope;
}

export interface PluginActivityTally {
  count: bigint;
  durationMsSum: bigint;
  errors: bigint;
}

export interface PluginActivityBucketDelta extends PluginActivityKey, PluginActivityTally {
  readonly bucketStart: Date;
  readonly resolution: PluginActivityResolution;
}

const RESOLUTIONS = Object.values(PluginActivityResolution);

/**
 * Holds counts between flushes (#67). Each sample adds to its Minute, Hour
 * and Day bucket at once, so a drained entry is already a finished delta and a
 * restored one merges back under the same key without being counted twice.
 */
export class PluginActivityAccumulator {
  private entries = new Map<string, PluginActivityBucketDelta>();

  /** The number of bucket entries held, one Minute entry per minute, plus its Hour and Day entries. */
  get size(): number {
    return this.entries.size;
  }

  add(key: PluginActivityKey, failed: boolean, durationMs: number | undefined, at: Date): void {
    for (const resolution of RESOLUTIONS) {
      this.merge({
        ...key,
        resolution,
        bucketStart: bucketStart(at, resolution),
        count: 1n,
        errors: failed ? 1n : 0n,
        durationMsSum: BigInt(wholeDuration(durationMs)),
      });
    }
  }

  /** Hands over everything held and starts empty. */
  drain(): PluginActivityBucketDelta[] {
    const deltas = [...this.entries.values()];
    this.entries = new Map();

    return deltas;
  }

  /** Puts deltas from a failed flush back, adding to anything newer. */
  restore(deltas: readonly PluginActivityBucketDelta[]): void {
    for (const delta of deltas) {
      this.merge({ ...delta });
    }
  }

  private merge(delta: PluginActivityBucketDelta): void {
    const id = entryId(delta);
    const held = this.entries.get(id);

    if (held === undefined) {
      this.entries.set(id, delta);
      return;
    }

    this.entries.set(id, {
      ...held,
      count: held.count + delta.count,
      errors: held.errors + delta.errors,
      durationMsSum: held.durationMsSum + delta.durationMsSum,
    });
  }
}

function entryId(delta: PluginActivityBucketDelta): string {
  return JSON.stringify([
    delta.pluginId,
    delta.installedAt.getTime(),
    delta.scopeType,
    delta.scopeId,
    delta.counter,
    delta.label,
    delta.resolution,
    delta.bucketStart.getTime(),
  ]);
}

/**
 * Only a finite, positive duration counts: NaN and Infinity would make BigInt
 * throw in the caller's hot path, and a negative one (a clock step) would
 * lower the sum.
 */
function wholeDuration(durationMs: number | undefined): number {
  return durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0;
}
