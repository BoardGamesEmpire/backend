import { settleWithin } from '@bge/plugin';
import type { AnalyticsBatch } from '@boardgamesempire/plugin-contract';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import type { AnalyticsRecipient } from './analytics-recipients.service';
import { AnalyticsSinkScope } from './analytics-sink-scope';

/**
 * How many deliveries one sink may have unfinished (#49). Each holds its own
 * copy of a batch, so this bounds the memory a stuck sink can hold.
 */
export const MAX_DELIVERIES_PER_SINK = 50;

/** How long a delivery runs before the server says it is slow. It keeps its place. */
export const SLOW_DELIVERY_WARNING_MS = 30_000;

/** How long shutdown waits for the deliveries still running. */
export const ANALYTICS_SHUTDOWN_WAIT_MS = 5_000;

/**
 * The error names that reach the log: a class name ending in `Error`. A sink
 * can name its error anything, the device id included, so any other is left out.
 */
const LOGGED_ERROR_NAME = /^(?=.{1,64}$)(?:[A-Z][A-Za-z0-9]*)?Error$/;

/** The system task a delivery runs as, and what it names as its trigger. */
const DELIVERY_REASON = 'analytics-delivery';

/**
 * Hands a batch to the analytics sinks, from memory (#49): nothing is stored,
 * queued or retried.
 *
 * Capacity is per sink, so a slow sink never takes room from a healthy one. A
 * sink with no room misses the batch, as it would in an outage.
 *
 * The server never tells a sink who sent a batch: everything a delivery does
 * runs in the sink's scope (`AnalyticsSinkScope`), where nothing of the request
 * can be seen, the server's own warnings about it included.
 */
@Injectable()
export class AnalyticsDeliveryService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(AnalyticsDeliveryService.name);

  /** The unfinished deliveries of each sink, by slug. */
  private readonly running = new Map<string, Set<Promise<void>>>();

  private shuttingDown = false;

  constructor(private readonly sinkScope: AnalyticsSinkScope) {}

  /**
   * Starts a delivery to each recipient with room and returns at once. False
   * when there are recipients and none has room, or the server is shutting
   * down: nothing was started, so the client may send the batch again.
   */
  accept(batch: AnalyticsBatch, recipients: readonly AnalyticsRecipient[]): boolean {
    if (this.shuttingDown) {
      return false;
    }

    let started = 0;

    for (const recipient of recipients) {
      const running = this.runningFor(recipient.slug);

      if (running.size >= MAX_DELIVERIES_PER_SINK) {
        continue;
      }

      // Its own copy: what one sink does to a batch, the next doesn't see.
      const copy = structuredClone(batch);
      this.sinkScope.run(recipient.pluginId, DELIVERY_REASON, () => this.start(recipient, copy, running));
      started++;
    }

    return started > 0 || recipients.length === 0;
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;

    const unfinished = [...this.running.values()].flatMap((running) => [...running]);
    const wait = await settleWithin(() => Promise.all(unfinished), ANALYTICS_SHUTDOWN_WAIT_MS);

    if (wait.ended === 'timed-out') {
      const left = [...this.running.values()].reduce((count, running) => count + running.size, 0);
      this.logger.warn(`Shutting down with ${left} analytics deliveries unfinished`);
    }
  }

  private runningFor(slug: string): Set<Promise<void>> {
    let running = this.running.get(slug);

    if (running === undefined) {
      running = new Set();
      this.running.set(slug, running);
    }

    return running;
  }

  private start(recipient: AnalyticsRecipient, batch: AnalyticsBatch, running: Set<Promise<void>>): void {
    const delivery = this.deliver(recipient, batch);
    running.add(delivery);
    // The place is given back when the delivery ends and not before: one that
    // never ends still holds its copy.
    void delivery.then(() => running.delete(delivery));

    if (running.size === MAX_DELIVERIES_PER_SINK) {
      this.logger.warn(
        `Analytics sink '${recipient.slug}' has ${MAX_DELIVERIES_PER_SINK} deliveries unfinished and gets no more until one ends`,
      );
    }
  }

  /** Never rejects: a sink's failure is logged, and the others are not its concern. */
  private async deliver(recipient: AnalyticsRecipient, batch: AnalyticsBatch): Promise<void> {
    const slow = setTimeout(
      () =>
        this.logger.warn(
          `Analytics sink '${recipient.slug}' has not finished a delivery after ${SLOW_DELIVERY_WARNING_MS} ms; it keeps its place`,
        ),
      SLOW_DELIVERY_WARNING_MS,
    );
    slow.unref();

    try {
      await recipient.sink.deliver(batch);
    } catch (error) {
      // The name alone: a sink's message can quote the batch, device id and all.
      this.logger.warn(`Analytics sink '${recipient.slug}' did not take a batch: ${errorName(error)}`);
    } finally {
      clearTimeout(slow);
    }
  }
}

/** The name of what a sink threw. It is read once: reading can throw, and can answer differently the next time. */
function errorName(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : undefined;

    if (typeof name === 'string' && LOGGED_ERROR_NAME.test(name)) {
      return name;
    }
  } catch {
    // Read below as unknown.
  }

  return 'unknown error';
}
