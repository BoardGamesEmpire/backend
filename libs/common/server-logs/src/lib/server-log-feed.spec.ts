import { livePresenceKey } from '@bge/live';
import { buildBasePinoOptions, logTap, nestLoggerFromPino } from '@bge/logger';
import { Logger } from '@nestjs/common';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import type { ServerLogLevel, ServerLogMessage } from './server-log';
import { SERVER_LOG_LEVELS, serverLogChannel, serverLogMessageSchema, serverLogTopic } from './server-log';
import { ServerLogFeed } from './server-log-feed';

const DATABASE = 3;
const WATCH_MS = 2_000;
const FLUSH_MS = 250;

/** A promise settled from outside. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  reject(error: Error): void;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });

  return { promise, reject, resolve };
}

/** The sockets client as the feed uses it: a presence count per level, and publishes it records. */
class FakeClient {
  /** What a presence read answers with, in place of the counts, when set. */
  countsHeld?: Promise<unknown>;

  /** The levels someone follows. */
  readonly followed = new Set<ServerLogLevel>();

  readonly options = { db: DATABASE };
  readonly publish = jest.fn<Promise<number>, [channel: string, message: string]>(() => Promise.resolve(1));

  /** How many presence reads were sent. */
  reads = 0;

  /** What a presence read fails with, when set. */
  readFailure?: Error;

  /** The connection's state, as iovalkey names it. */
  status = 'ready';

  pipeline() {
    const keys: string[] = [];
    const chain = {
      eval: (_script: string, _keyCount: number, key: string) => {
        keys.push(key);

        return chain;
      },
      exec: async (): Promise<Array<[null, number]>> => {
        this.reads += 1;
        await this.countsHeld;
        if (this.readFailure) {
          throw this.readFailure;
        }

        const present = [...this.followed].map((level) => livePresenceKey(serverLogTopic(level)));

        return keys.map((key) => [null, present.includes(key) ? 1 : 0]);
      },
    };

    return chain;
  }

  /** Every message published so far, as a subscriber would read it. */
  get messages(): ServerLogMessage[] {
    return this.publish.mock.calls.map(([, message]) => serverLogMessageSchema.parse(JSON.parse(message)));
  }

  /** The messages of every record published so far at `level`, in order. */
  textsOf(level: ServerLogLevel): Array<string | null> {
    return this.messages.flatMap(({ levels }) => levels[level]?.records.map(({ message }) => message) ?? []);
  }
}

describe('ServerLogFeed (#876)', () => {
  let client: FakeClient;
  let feed: ServerLogFeed;
  let logger: pino.Logger;

  /** A feed over a real logger, built from the options every process role uses, its transport aside. */
  const start = (configured = 'info'): void => {
    const destination = new Writable({ write: (_chunk, _encoding, done) => done() });
    logger = pino({ ...buildBasePinoOptions({ LOG_LEVEL: configured }), transport: undefined }, destination);
    // Nest's logger writes to the same tap, as it does in every process role.
    Logger.overrideLogger(nestLoggerFromPino(logger));
    feed = new ServerLogFeed(client as never, { logger, processRole: 'worker' });
    feed.onApplicationBootstrap();
  };

  /** Follows `levels`, and waits for the feed to find out. */
  const follow = async (...levels: ServerLogLevel[]): Promise<void> => {
    client.followed.clear();
    levels.forEach((level) => client.followed.add(level));
    await jest.advanceTimersByTimeAsync(WATCH_MS);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    client = new FakeClient();
  });

  afterEach(() => {
    feed.beforeApplicationShutdown();
    Logger.overrideLogger(['log', 'error', 'warn', 'debug', 'verbose', 'fatal']);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('does no work for a record while nobody follows (#876)', async () => {
    start();
    await jest.advanceTimersByTimeAsync(0);
    const timers = jest.getTimerCount();

    logger.info('unfollowed');
    expect(jest.getTimerCount()).toBe(timers);

    await jest.advanceTimersByTimeAsync(3 * WATCH_MS);
    expect(client.reads).toBe(4);
    expect(client.publish).not.toHaveBeenCalled();

    // What was logged before anyone followed isn't sent to who follows next.
    await follow('info');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.publish).not.toHaveBeenCalled();
  });

  it('asks at once who follows, so a restart is not a gap of two seconds (#876)', async () => {
    client.followed.add('info');
    start();
    await jest.advanceTimersByTimeAsync(0);

    logger.info('early');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);

    expect(client.textsOf('info')).toEqual(['early']);
  });

  it('publishes only the followed levels, on a channel named after the Redis database (#876)', async () => {
    start();
    await follow('info', 'error');

    logger.info('one');
    logger.warn('nobody follows warn');
    logger.error('two');
    logger.info('three');
    expect(client.publish).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(FLUSH_MS);

    expect(client.publish).toHaveBeenCalledTimes(1);
    expect(client.publish.mock.calls[0]?.[0]).toBe(serverLogChannel(DATABASE));
    expect(client.messages[0]).toMatchObject({ instance: expect.any(String), processRole: 'worker' });
    expect(Object.keys(client.messages[0]?.levels ?? {}).sort()).toEqual(['error', 'info']);
    expect(client.textsOf('info')).toEqual(['one', 'three']);
    expect(client.textsOf('error')).toEqual(['two']);
  });

  it.each(['info', 'silent', 'debug'])(
    'logs at the lowest followed level, and returns to its own when they leave (#876), configured %s',
    async (configured) => {
      start(configured);
      const levelWrites = jest.fn();
      logger.on('level-change', levelWrites);

      await follow('error', 'debug');
      expect(logger.level).toBe('debug');
      logger.debug('followed');
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      expect(client.textsOf('debug')).toEqual(['followed']);

      await follow('error');
      expect(logger.level).toBe(configured === 'silent' ? 'error' : configured);

      await follow();
      expect(logger.level).toBe(configured);

      // The property is written only when it changes.
      await jest.advanceTimersByTimeAsync(3 * WATCH_MS);
      expect(levelWrites).toHaveBeenCalledTimes({ debug: 0, info: 2, silent: 3 }[configured] ?? NaN);
    },
  );

  it('stops, returns to its own level and logs nothing when Redis cannot be read (#876)', async () => {
    start();
    await follow('debug');
    expect(logger.level).toBe('debug');
    const written = jest.spyOn(logTap, 'write');

    client.readFailure = new Error('Redis went away');
    await jest.advanceTimersByTimeAsync(WATCH_MS);
    expect(logger.level).toBe('info');
    expect(written).not.toHaveBeenCalled();

    logger.info('while it is away');
    await jest.advanceTimersByTimeAsync(10 * WATCH_MS);
    expect(client.publish).not.toHaveBeenCalled();
    expect(written).toHaveBeenCalledTimes(1);

    client.readFailure = undefined;
    await jest.advanceTimersByTimeAsync(WATCH_MS);
    logger.debug('it is back');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.textsOf('debug')).toEqual(['it is back']);
  });

  // iovalkey queues a command sent while it is not connected, and then doesn't
  // quit at once: shutdown would wait a second and log a failure.
  it('sends Redis nothing while its client is not connected (#876)', async () => {
    start();
    await follow('debug');
    const reads = client.reads;

    logger.debug('gathered as the connection goes');
    client.status = 'reconnecting';
    await jest.advanceTimersByTimeAsync(10 * WATCH_MS);
    expect(client.publish).not.toHaveBeenCalled();
    expect(client.reads).toBe(reads);
    expect(logger.level).toBe('info');

    client.status = 'ready';
    await jest.advanceTimersByTimeAsync(WATCH_MS);
    logger.debug('it is back');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.textsOf('debug')).toEqual(['it is back']);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('Command timed out'))],
    [
      'throws',
      () => {
        throw new Error('Connection is closed.');
      },
    ],
  ])('keeps going after a publish that %s, and logs nothing (#876)', async (_, fails) => {
    start();
    await follow('debug');
    const written = jest.spyOn(logTap, 'write');
    client.publish.mockImplementationOnce(fails);

    logger.debug('lost');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.publish).toHaveBeenCalledTimes(1);

    logger.debug('sent');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.publish).toHaveBeenCalledTimes(2);
    expect(client.textsOf('debug')).toEqual(['lost', 'sent']);
    // Only the two lines above were ever logged.
    expect(written).toHaveBeenCalledTimes(2);
  });

  // Nest's logger and pino both write to the tap here, so a line of the feed's
  // own would become a record, whose publish would log again.
  it('its own work makes no record, with debug followed (#876)', async () => {
    start();
    await follow('trace', 'debug');
    logger.debug('the one record');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.publish).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(client.publish).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while an earlier publish is unanswered, and counts what it drops (#876)', async () => {
    start();
    await follow('info');
    const unanswered = deferred<number>();
    client.publish.mockReturnValueOnce(unanswered.promise);

    logger.info('first');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    for (let count = 0; count < 503; count++) {
      logger.info(String(count));
    }

    await jest.advanceTimersByTimeAsync(10 * FLUSH_MS);
    expect(client.publish).toHaveBeenCalledTimes(1);

    unanswered.resolve(1);
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(client.publish).toHaveBeenCalledTimes(2);
    expect(client.messages[1]?.levels.info?.records).toHaveLength(500);
    expect(client.messages[1]?.levels.info?.dropped).toBe(3);
  });

  it.each(['resolves', 'rejects'])(
    'sends what came in during a publish once it settles, with no further line logged (#876): it %s',
    async (settles) => {
      start();
      await follow('info');
      const unanswered = deferred<number>();
      client.publish.mockReturnValueOnce(unanswered.promise);

      logger.info('first');
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      logger.info('meanwhile');
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      expect(client.publish).toHaveBeenCalledTimes(1);

      if (settles === 'resolves') {
        unanswered.resolve(1);
      } else {
        unanswered.reject(new Error('Command timed out'));
      }

      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      expect(client.textsOf('info')).toEqual(['first', 'meanwhile']);
    },
  );

  it('one slow watch check at a time (#876)', async () => {
    const held = deferred<void>();
    client.countsHeld = held.promise;
    start();
    await jest.advanceTimersByTimeAsync(5 * WATCH_MS);
    expect(client.reads).toBe(1);

    held.resolve();
    await jest.advanceTimersByTimeAsync(WATCH_MS);
    expect(client.reads).toBe(2);
  });

  it('puts its level back and stops at shutdown (#876)', async () => {
    start();
    await follow('debug');
    logger.debug('waiting for its flush');

    feed.beforeApplicationShutdown();

    expect(logger.level).toBe('info');
    expect(jest.getTimerCount()).toBe(0);
    logger.info('after');
    await jest.advanceTimersByTimeAsync(10 * WATCH_MS);
    expect(client.publish).not.toHaveBeenCalled();
    expect(client.reads).toBe(2);

    // The tap is free again, for the next feed started in this process.
    const detach = logTap.attach(() => undefined);
    detach();
  });

  it('a watch check that answers after shutdown leaves the level alone (#876)', async () => {
    start();
    await jest.advanceTimersByTimeAsync(0);
    const held = deferred<void>();
    client.countsHeld = held.promise;
    client.followed.add('debug');
    await jest.advanceTimersByTimeAsync(WATCH_MS);

    feed.beforeApplicationShutdown();
    held.resolve();
    await jest.advanceTimersByTimeAsync(0);

    expect(logger.level).toBe('info');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a publish that settles after shutdown starts nothing (#876)', async () => {
    start();
    await follow('info');
    const unanswered = deferred<number>();
    client.publish.mockReturnValueOnce(unanswered.promise);
    logger.info('first');
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    logger.info('meanwhile');

    feed.beforeApplicationShutdown();
    unanswered.reject(new Error('Connection is closed.'));
    await jest.advanceTimersByTimeAsync(10 * FLUSH_MS);

    expect(client.publish).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  // A boot that fails, or a context closed before it started.
  it('shuts down without having started (#876)', () => {
    start('warn');
    feed.beforeApplicationShutdown();
    feed = new ServerLogFeed(client as never, { logger, processRole: 'worker' });

    feed.beforeApplicationShutdown();

    expect(logger.level).toBe('warn');
  });

  it('follows every level there is (#876)', async () => {
    start();
    await follow(...SERVER_LOG_LEVELS);
    for (const level of SERVER_LOG_LEVELS) {
      logger[level](level);
    }

    await jest.advanceTimersByTimeAsync(FLUSH_MS);

    expect(SERVER_LOG_LEVELS.map((level) => client.textsOf(level))).toEqual(SERVER_LOG_LEVELS.map((level) => [level]));
  });
});

// A line this lib logged would come back as a record to publish.
it('no file of this lib logs, through Nest or the console (#876)', () => {
  const sources = readdirSync(__dirname).filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'));
  expect(sources).toContain('server-log-feed.ts');

  const logging = sources.filter((file) =>
    /\bconsole\b|\bLogger\b[^;]*from '@nestjs\/common'|\blogFailure\b/.test(
      readFileSync(join(__dirname, file), 'utf8'),
    ),
  );

  expect(logging).toEqual([]);
});
