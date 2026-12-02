import type { PluginUnit } from '@bge/actor-context';
import { AuditContextService, SERVER_PLUGIN_UNIT, SystemActorScope } from '@bge/actor-context';
import {
  describeDatabaseError,
  isDatabaseUnavailableError,
  isDeadlockError,
  PluginActivityCounter,
  scopeCoordinatesOfUnit,
} from '@bge/database';
import { BGE_OTEL_ATTRIBUTES } from '@bge/otel';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Attributes, Counter, Histogram } from '@opentelemetry/api';
import { metrics } from '@opentelemetry/api';
import type { PluginActivityBucketDelta, PluginActivityKey } from './plugin-activity.accumulator';
import { PluginActivityAccumulator } from './plugin-activity.accumulator';
import { retentionCutoff } from './plugin-activity.buckets';
import { PluginActivityStore } from './plugin-activity.store';
import type { PluginActivitySample } from './plugin-activity.types';

const FLUSH_INTERVAL_NAME = 'plugin-activity-flush';
const FLUSH_INTERVAL_MS = 15_000;

const METER_NAME = 'bge-plugin-activity';

const COUNTERS: ReadonlySet<string> = new Set(Object.values(PluginActivityCounter));

/** While writes keep failing, at most one log line a minute between the first failure and the recovery. */
const OUTAGE_LOG_INTERVAL_MS = 60_000;

/**
 * How many distinct causes of a broken sample are logged before the rest go
 * unlogged. Each is logged once, so a hook on a hot path can't flood the log,
 * and the cap keeps a cause that varies per call from growing the set.
 */
const MAX_LOGGED_SAMPLE_CAUSES = 20;

/**
 * The longest label kept, in UTF-8 bytes (#67). The label is part of the
 * bucket's primary key, and Postgres refuses a B-tree entry past about 2.7 KB
 * (SQLSTATE 54000), a failure the recorder drops whole batches for. A
 * declared host is at most 253 bytes, but a plugin manifest puts no limit on
 * an event name, so one plugin emitting a long one would otherwise lose every
 * plugin's counts in each batch it lands in.
 */
const MAX_LABEL_BYTES = 512;

/**
 * Counts what plugins do (#67). The hooks around outbound calls, emits and
 * driver calls report each one here. The recorder counts it against the
 * consent unit the plugin acted as, adds it up in memory, and writes the
 * sums to Postgres every 15 seconds and once more at shutdown.
 *
 * - **Attribution.** A sample counts against the unit of the plugin actor in
 *   scope when that actor is the same plugin. Anything else (no actor, a
 *   user, another plugin's work) counts against the Server unit, which is
 *   where the plugin's own work runs.
 * - **Never in the way.** `record` is synchronous and never throws: counting
 *   must not fail or slow the call it counts. A broken sample is dropped and
 *   its cause logged once.
 * - **OTel too.** Each sample also goes to an OTel counter, and to a
 *   histogram when it was timed, tagged with the plugin slug, counter, label
 *   and the unit's consent scope only. Metrics leave the server more widely
 *   than the database, so they never carry a household or user id.
 * - **One write at a time.** A flush asked for while one runs gets the
 *   running one's promise.
 * - **Failed writes.** A batch the database couldn't take because it was
 *   down or the write lost a deadlock goes back into memory for the next
 *   flush, minus any bucket already past its retention, so a long outage
 *   holds at most one retention window. Any other failure is dropped: only
 *   those two are known to pass on a retry, and a batch that fails the same
 *   way every time would otherwise block every flush after it. An outage
 *   logs when it starts (with the stack), at most once a minute while it
 *   lasts, and when writes recover. The flush at shutdown has no next
 *   flush: what it can't write is logged as dropped.
 */
@Injectable()
export class PluginActivityRecorder implements BeforeApplicationShutdown {
  private readonly accumulator = new PluginActivityAccumulator();
  private readonly counts: Counter;
  private readonly durations: Histogram;
  private readonly logger = new Logger(PluginActivityRecorder.name);
  private readonly loggedSampleCauses = new Set<string>();

  /** The writes that failed since the outage's last log line, and when that line was. */
  private outage: { failedSinceLog: number; lastLoggedAt: number } | null = null;

  private running: Promise<void> | null = null;

  /** Set for the flush at shutdown, which no flush follows to write what it puts back. */
  private shuttingDown = false;

  constructor(
    private readonly store: PluginActivityStore,
    private readonly auditContext: AuditContextService,
    private readonly systemActorScope: SystemActorScope,
  ) {
    const meter = metrics.getMeter(METER_NAME);

    this.counts = meter.createCounter('plugin.activity.count', {
      description: 'What plugins did: outbound calls, emits, driver calls and refusals.',
    });
    this.durations = meter.createHistogram('plugin.activity.duration', {
      description: 'How long timed plugin activity took.',
      unit: 'ms',
    });
  }

  record(sample: PluginActivitySample): void {
    let unit: PluginUnit;

    try {
      assertWellFormed(sample);
      unit = this.unitFor(sample.pluginId);
      this.accumulator.add(keyOf(sample, unit), sample.failed, sample.durationMs, new Date());
    } catch (error) {
      this.logBrokenSample('Dropped a plugin activity sample', error);
      return;
    }

    // Apart from the count above, so a failing meter can't cost the count.
    try {
      this.mirror(sample, unit);
    } catch (error) {
      this.logBrokenSample('Could not send a plugin activity sample to OTel', error);
    }
  }

  @Interval(FLUSH_INTERVAL_NAME, FLUSH_INTERVAL_MS)
  flush(now: Date = new Date()): Promise<void> {
    if (this.running === null) {
      this.running = this.write(now).finally(() => {
        this.running = null;
      });
    }

    return this.running;
  }

  async beforeApplicationShutdown(): Promise<void> {
    // The running flush drained before the latest samples came in, so wait
    // for it, then write what's left before the pool closes.
    while (this.running !== null) {
      await this.running;
    }

    // Set only now: what the running flush put back, this last one writes.
    this.shuttingDown = true;
    await this.flush();
  }

  /** Writes everything held. Never rejects: a failed batch is put back or dropped. */
  private async write(now: Date): Promise<void> {
    const deltas = this.accumulator.drain();

    if (deltas.length === 0) {
      return;
    }

    try {
      await this.systemActorScope.run(FLUSH_INTERVAL_NAME, () => this.store.add(deltas));
    } catch (error) {
      this.handleFailedWrite(deltas, error, now);
      return;
    }

    if (this.outage !== null) {
      this.logger.log(`Plugin activity writes recovered; ${this.outage.failedSinceLog} failed since the last report`);
      this.outage = null;
    }
  }

  private handleFailedWrite(deltas: readonly PluginActivityBucketDelta[], error: unknown, now: Date): void {
    const { message, stack } = errorParts(error);

    if (!isDatabaseUnavailableError(error) && !isDeadlockError(error)) {
      this.logger.error(
        `Dropped ${deltas.length} plugin activity bucket delta(s): the write failed in a way a retry isn't ` +
          `known to cure (${describeDatabaseError(error)}): ${message}`,
        stack,
      );
      return;
    }

    // No flush follows the one at shutdown, so its counts are lost. Said so
    // every time, outage or not: held quietly, they would vanish unreported.
    if (this.shuttingDown) {
      this.logger.error(
        `Dropped ${deltas.length} plugin activity bucket delta(s) at shutdown: the last write failed ` +
          `(${describeDatabaseError(error)}): ${message}`,
        stack,
      );
      return;
    }

    const kept = deltas.filter((delta) => !pastRetention(delta, now));
    const expired = deltas.length - kept.length;

    this.accumulator.restore(kept);
    this.logOutage(now, stack, () => {
      const dropped = expired > 0 ? ` and dropping ${expired} already past their retention` : '';

      return `holding ${kept.length} plugin activity bucket delta(s) for the next flush${dropped} (${describeDatabaseError(error)}): ${message}`;
    });
  }

  /**
   * Logs a retryable write failure: the first with its stack, then at most
   * one line a minute, so an outage doesn't log every 15 seconds.
   */
  private logOutage(now: Date, stack: string | undefined, detail: () => string): void {
    const at = now.getTime();

    if (this.outage === null) {
      this.outage = { failedSinceLog: 0, lastLoggedAt: at };
      this.logger.error(`Plugin activity writes started failing; ${detail()}`, stack);
      return;
    }

    this.outage.failedSinceLog += 1;

    if (at - this.outage.lastLoggedAt < OUTAGE_LOG_INTERVAL_MS) {
      return;
    }

    this.logger.error(
      `Plugin activity writes still failing, ${this.outage.failedSinceLog} since the last report; ${detail()}`,
    );
    this.outage = { failedSinceLog: 0, lastLoggedAt: at };
  }

  /**
   * Logs a sample's failure the first time its cause is seen. A warn with the
   * cause's name and message only: the second argument of `warn` is the
   * logger's context, not a stack. It can't throw either: it runs inside
   * `record`, which never does.
   */
  private logBrokenSample(what: string, error: unknown): void {
    try {
      const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const id = `${what}\n${cause}`;

      if (this.loggedSampleCauses.has(id) || this.loggedSampleCauses.size >= MAX_LOGGED_SAMPLE_CAUSES) {
        return;
      }

      this.loggedSampleCauses.add(id);
      this.logger.warn(`${what}; logged once per cause: ${cause}`);
    } catch {
      // The log failed too. `record` still returns quietly.
    }
  }

  private mirror(sample: PluginActivitySample, unit: PluginUnit): void {
    const attributes: Attributes = {
      [BGE_OTEL_ATTRIBUTES.PLUGIN_SLUG]: sample.slug,
      [BGE_OTEL_ATTRIBUTES.PLUGIN_ACTIVITY_COUNTER]: sample.counter,
      [BGE_OTEL_ATTRIBUTES.PLUGIN_ACTIVITY_LABEL]: sample.label,
      [BGE_OTEL_ATTRIBUTES.ACTOR_PLUGIN_UNIT_SCOPE]: unit.scopeType,
    };

    this.counts.add(1, attributes);

    if (sample.durationMs !== undefined && Number.isFinite(sample.durationMs) && sample.durationMs >= 0) {
      this.durations.record(sample.durationMs, attributes);
    }
  }

  /** The unit of the plugin actor in scope if it's this plugin; otherwise the Server unit. */
  private unitFor(pluginId: string): PluginUnit {
    const actor = this.auditContext.getActor();

    return actor?.kind === 'plugin' && actor.pluginId === pluginId ? actor.unit : SERVER_PLUGIN_UNIT;
  }
}

/**
 * The bucket key: the unit's coordinates as plugin grants store them, so the
 * Server unit's scope id is `SERVER_SCOPE_SENTINEL` and the others' is the
 * household or user id.
 */
function keyOf(sample: PluginActivitySample, unit: PluginUnit): PluginActivityKey {
  const { scopeType, scopeId } = scopeCoordinatesOfUnit(unit);

  return {
    pluginId: sample.pluginId,
    installedAt: sample.installedAt,
    scopeType,
    scopeId,
    counter: sample.counter,
    label: sample.label,
  };
}

/** Whether the retention sweep would already delete the delta's bucket, by the cutoff it uses. */
function pastRetention(delta: PluginActivityBucketDelta, now: Date): boolean {
  return delta.bucketStart.getTime() < retentionCutoff(delta.resolution, now).getTime();
}

/**
 * Refuses a sample Postgres would refuse (#67). A hook passes values the
 * database can't hold: an unknown counter fails the enum cast, a NUL byte
 * fails any text column, a label past `MAX_LABEL_BYTES` can fail the
 * primary key's index, and an invalid install time can't be written at all. Left in, one such sample would fail, and drop, every
 * batch it lands in. The messages are fixed, so each logs once.
 */
function assertWellFormed(sample: PluginActivitySample): void {
  if (!COUNTERS.has(sample.counter)) {
    throw new RangeError('Unknown plugin activity counter');
  }

  if (!isStorableText(sample.pluginId)) {
    throw new RangeError('Plugin activity sample has an empty or unstorable plugin id');
  }

  // Written as an ISO instant, which an invalid Date throws on.
  if (!(sample.installedAt instanceof Date) || Number.isNaN(sample.installedAt.getTime())) {
    throw new RangeError('Plugin activity sample has no valid install time');
  }

  if (!isStorableText(sample.label)) {
    throw new RangeError('Plugin activity sample has an empty or unstorable label');
  }

  if (Buffer.byteLength(sample.label, 'utf8') > MAX_LABEL_BYTES) {
    throw new RangeError(`Plugin activity sample has a label longer than ${MAX_LABEL_BYTES} bytes`);
  }
}

function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\u0000');
}

/** Message and stack, logged as separate arguments: nestjs-pino drops an Error passed whole. */
function errorParts(error: unknown): { message: string; stack: string | undefined } {
  return error instanceof Error
    ? { message: error.message, stack: error.stack }
    : { message: String(error), stack: undefined };
}
