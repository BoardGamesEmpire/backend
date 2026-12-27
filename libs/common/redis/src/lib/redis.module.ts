import type { ModuleMetadata } from '@nestjs/common';
import { DynamicModule, Module, Provider } from '@nestjs/common';
import type { Redis, RedisOptions } from 'iovalkey';
import { logFirstError } from './log-first-error';
import { createRedisClient } from './redis-client.factory';
import {
  BgeRedisAsyncConnectionOptions,
  BgeRedisConnectionConfig,
  BgeRedisModuleAsyncOptions,
} from './redis-connection.config';
import { RedisLifecycleManager } from './redis-lifecycle.service';
import { CACHE_REDIS_CLIENT, QUEUE_REDIS_CLIENT, SOCKETS_REDIS_CLIENT } from './redis.tokens';

/**
 * How long a command on the sockets client may wait for its reply before it
 * rejects with "Command timed out" (#1538). `maxRetriesPerRequest` bounds a
 * disconnected client only; a connection Redis holds open without answering
 * would otherwise leave a presence read, a presence cleanup at shutdown or a
 * frame's publish waiting for good. Each of those already treats a rejection
 * as a failure it logs and gets past: a read answers "watched", a write warns.
 *
 * Generous against a Redis answering in about a millisecond, and short enough
 * that a hung one costs a publisher a second, not its job.
 */
export const SOCKETS_COMMAND_TIMEOUT_MS = 1_000;

/**
 * Global module providing shared iovalkey clients for the BGE backend.
 *
 * Provides up to three injection tokens, each registered independently:
 *
 *   - `CACHE_REDIS_CLIENT` — for the cache (via @keyv/valkey), gateway
 *     config events pub/sub, rate-limit counters (#341), and the Redis
 *     health indicator. Configured
 *     with `maxRetriesPerRequest: 3` for fail-fast cache semantics.
 *   - `QUEUE_REDIS_CLIENT` — for BullMQ `Queue` / `FlowProducer` instances.
 *     Configured with `maxRetriesPerRequest: null` per BullMQ requirements.
 *   - `SOCKETS_REDIS_CLIENT` — an iovalkey client on the sockets database, for
 *     publishing live topic frames from processes without a Socket.IO server,
 *     for reading and recording a live topic's presence (#1538), and for
 *     publishing a process's log records while someone follows them (#876).
 *     Configured with `maxRetriesPerRequest: 3` and a command timeout of
 *     {@link SOCKETS_COMMAND_TIMEOUT_MS}: a frame and a presence entry are
 *     hints, so a call fails fast, also when Redis stops answering.
 *
 * Each connection is independently optional — only the providers for the
 * connections you configure are registered. This allows worker processes
 * to register only the queue connection, cache-only services to register
 * only the cache connection, and so on.
 *
 * Deliberately does NOT manage the Socket.IO streams adapter connection —
 * that adapter requires `node-redis` rather than iovalkey and remains owned
 * by `RedisIoAdapter`. The sockets client here points at the same database but
 * never subscribes: it publishes and keeps presence entries. What subscribes, as
 * the api does for server logs, does so on a duplicate of its own. See
 * docs/REDIS.md for the full connection topology.
 */
@Module({})
export class RedisModule {
  static forRootAsync(options: BgeRedisModuleAsyncOptions): DynamicModule {
    if (!options.cache && !options.queue && !options.sockets) {
      throw new Error(
        'RedisModule.forRootAsync requires at least one of `cache`, `queue` or `sockets` to be configured.',
      );
    }

    const providers: Provider[] = [];
    const imports: ModuleMetadata['imports'] = [];

    if (options.cache) {
      providers.push(this.buildClientProvider(CACHE_REDIS_CLIENT, 'cache', options.cache, { maxRetriesPerRequest: 3 }));
      imports.push(...(options.cache.imports ?? []));
    }

    if (options.queue) {
      providers.push(
        this.buildClientProvider(QUEUE_REDIS_CLIENT, 'queue', options.queue, { maxRetriesPerRequest: null }),
      );
      imports.push(...(options.queue.imports ?? []));
    }

    if (options.sockets) {
      providers.push(
        this.buildClientProvider(SOCKETS_REDIS_CLIENT, 'sockets', options.sockets, {
          commandTimeout: SOCKETS_COMMAND_TIMEOUT_MS,
          maxRetriesPerRequest: 3,
        }),
      );
      imports.push(...(options.sockets.imports ?? []));
    }

    providers.push(RedisLifecycleManager);

    const exports_: Array<symbol> = [];
    if (options.cache) {
      exports_.push(CACHE_REDIS_CLIENT);
    }

    if (options.queue) {
      exports_.push(QUEUE_REDIS_CLIENT);
    }

    if (options.sockets) {
      exports_.push(SOCKETS_REDIS_CLIENT);
    }

    return {
      module: RedisModule,
      global: true,
      imports,
      providers,
      exports: exports_,
    };
  }

  /**
   * Builds a Provider that resolves the connection config via the consumer's
   * `useFactory` and constructs the iovalkey client with per-token overrides
   * (e.g. retry policy specific to BullMQ vs cache semantics).
   *
   * Construction goes through `createRedisClient` rather than `new Redis(...)`
   * directly — see that function's docstring for the rationale.
   *
   * The client logs the first failure of an outage as `name`, and stays quiet
   * until it is connected again ({@link logFirstError}).
   */
  private static buildClientProvider(
    token: symbol,
    name: string,
    asyncOptions: BgeRedisAsyncConnectionOptions,
    overrides: Partial<RedisOptions> = {},
  ): Provider {
    return {
      provide: token,
      inject: asyncOptions.inject ?? [],
      // The DI container passes the resolved `inject` dependencies positionally;
      // we forward them to the consumer's factory and wrap the returned config
      // in an iovalkey client.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- passes the caller's injected values through to its own factory (#1321)
      useFactory: async (...args: any[]): Promise<Redis> => {
        const config: BgeRedisConnectionConfig = await asyncOptions.useFactory(...args);
        const client = createRedisClient(config, overrides);
        logFirstError(client, name);

        return client;
      },
    };
  }
}
