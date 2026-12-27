import { countFollowers } from '@bge/live-emitter';
import { logTap } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ServerLogLevel, ServerLogMessage } from './server-log';
import { SERVER_LOG_LEVELS, serverLogChannel, serverLogTopic } from './server-log';
import { ServerLogBatch } from './server-log-batch';
import { levelOfLine } from './server-log-record';
import type { ServerLogsOptions } from './server-logs.options';
import { SERVER_LOGS_OPTIONS } from './server-logs.options';

/** How often a process asks which levels are followed. */
const WATCH_INTERVAL_MS = 2_000;

/** How long records are gathered before they are published together. */
const FLUSH_DELAY_MS = 250;

const NOBODY: ReadonlySet<ServerLogLevel> = new Set();

/**
 * Publishes this process's log records while someone follows them (#876), on
 * the Redis pub/sub channel each api process subscribes to. Nothing is stored:
 * a record nobody is there to receive is gone.
 *
 * Every two seconds it asks Redis which levels are followed, and the process
 * logs at the lowest of them for as long as they are. Each transport target
 * keeps its own level, so what the process writes elsewhere doesn't change.
 *
 * **Nothing here may log**, nor anything it calls: a line it logged would be
 * one more record to publish, without end. So a failure is answered in silence.
 * A presence read that fails means nobody follows, and a publish that fails
 * loses its records.
 *
 * Neither is sent while the client isn't connected. It would wait in the
 * client's offline queue, and a client with commands waiting there doesn't quit
 * at once, so shutdown would wait a second and report a failure.
 *
 * Its work runs in timers, where a rejection nobody handles ends the process,
 * so {@link watch} and {@link flush} never reject.
 */
@Injectable()
export class ServerLogFeed implements BeforeApplicationShutdown, OnApplicationBootstrap {
  private readonly batch = new ServerLogBatch();
  private closed = false;
  private configuredLevel: string | undefined;
  private detach: (() => void) | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private followed = NOBODY;

  /** Tells this process apart from another of its role, and from its own last run. */
  private readonly instance = randomUUID();

  private publishing = false;
  private watching = false;
  private watchTimer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(SOCKETS_REDIS_CLIENT) private readonly client: Pick<Redis, 'options' | 'pipeline' | 'publish' | 'status'>,
    @Inject(SERVER_LOGS_OPTIONS) private readonly options: ServerLogsOptions,
  ) {}

  /** Starts watching. Boot doesn't wait for the first answer. */
  onApplicationBootstrap(): void {
    this.configuredLevel = this.options.logger.level;
    this.detach = logTap.attach((line) => this.onLine(line));
    this.watchTimer = setInterval(() => void this.watch(), WATCH_INTERVAL_MS);
    this.watchTimer.unref();
    void this.watch();
  }

  /** Before `RedisLifecycleManager` quits the client, on application shutdown. Waits for nothing. */
  beforeApplicationShutdown(): void {
    this.closed = true;
    this.detach?.();
    clearInterval(this.watchTimer);
    clearTimeout(this.flushTimer);
    this.follow(NOBODY);
  }

  private get isConnected(): boolean {
    return this.client.status === 'ready';
  }

  /** Reads who follows. A check still under way when the next is due stands for it. */
  private async watch(): Promise<void> {
    if (this.watching) {
      return;
    }

    this.watching = true;
    const followed = await this.readFollowed();
    this.watching = false;

    // An answer that comes after shutdown must not raise the level again.
    if (!this.closed) {
      this.follow(followed);
    }
  }

  /** The followed levels, or none when Redis can't tell. */
  private async readFollowed(): Promise<ReadonlySet<ServerLogLevel>> {
    if (!this.isConnected) {
      return NOBODY;
    }

    try {
      const counts = await countFollowers(this.client, SERVER_LOG_LEVELS.map(serverLogTopic));

      return new Set(SERVER_LOG_LEVELS.filter((_, index) => (counts[index] ?? 0) > 0));
    } catch {
      return NOBODY;
    }
  }

  /** Takes `followed` as the levels to publish, and logs at the lowest of them and the process's own. */
  private follow(followed: ReadonlySet<ServerLogLevel>): void {
    this.followed = followed;

    // Not started: the level is still the process's own.
    if (this.configuredLevel === undefined) {
      return;
    }

    const { logger } = this.options;
    const level = [...followed].reduce<string>(
      (lowest, each) => (this.severityOf(each) < this.severityOf(lowest) ? each : lowest),
      this.configuredLevel,
    );

    if (logger.level !== level) {
      logger.level = level;
    }
  }

  /** pino's number for a level. `silent` has none, and is above them all. */
  private severityOf(level: string): number {
    return this.options.logger.levels.values[level] ?? Infinity;
  }

  /** The log tap's listener. It runs inside every log call of the process. */
  private onLine(line: string): void {
    if (this.followed.size === 0) {
      return;
    }

    const level = levelOfLine(line);
    if (level === null || !this.followed.has(level)) {
      return;
    }

    this.batch.add(level, line);
    this.armFlush();
  }

  /**
   * Flushes the batch in a moment, unless that is already arranged. Not while
   * a publish is unanswered: until it settles the batch fills up and drops, so
   * a slow Redis holds one batch in memory and one on its way, never a queue.
   */
  private armFlush(): void {
    if (this.closed || this.publishing || this.flushTimer) {
      return;
    }

    this.flushTimer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS);
    this.flushTimer.unref();
  }

  private async flush(): Promise<void> {
    this.flushTimer = undefined;
    this.publishing = true;

    try {
      const message: ServerLogMessage = {
        instance: this.instance,
        levels: this.batch.take(),
        processRole: this.options.processRole,
      };
      if (this.isConnected) {
        await this.client.publish(serverLogChannel(this.client.options.db ?? 0), JSON.stringify(message));
      }
    } catch {
      // Lost, in silence, for the reason above.
    }

    this.publishing = false;

    // What came in meanwhile doesn't wait for the next line.
    if (!this.batch.isEmpty) {
      this.armFlush();
    }
  }
}
