import type { InjectionToken, ModuleMetadata } from '@nestjs/common';

/**
 * Shared Redis connection configuration shape used by all BGE Redis
 * configurations (cache, queue, websocket).
 *
 * Mirrors the structure used by `@keyv/redis` and `@keyv/valkey` connection
 * options so the same config object can drive both a Keyv-backed cache store
 * and a raw ioredis client.
 */
export interface BgeRedisConnectionConfig {
  database?: number;
  password?: string;

  socket: {
    ca?: string;
    cert?: string;
    host: string;
    key?: string;
    port: number;
    rejectUnauthorized?: boolean;
    tls: boolean;
  };

  username?: string;
}

/**
 * Async resolver for a single connection.
 *
 * Each connection in `RedisModule.forRootAsync` is configured independently
 * with its own `inject`/`useFactory` pair. This allows a single deployment
 * to source different connections from different config providers, and lets
 * a process configure only the connections it needs (e.g. a worker that
 * needs only the queue connection).
 */
export interface BgeRedisAsyncConnectionOptions {
  imports?: ModuleMetadata['imports'];
  inject?: InjectionToken[];

  // NestJS DI factories are inherently variadic; `any[]` here matches the
  // codebase convention (see GatewayConfigEventsModuleAsyncOptions).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Nest DI factory's arguments are whatever `inject` lists (#1321)
  useFactory: (...args: any[]) => Promise<BgeRedisConnectionConfig> | BgeRedisConnectionConfig;
}

/**
 * Async configuration entry point for `RedisModule.forRootAsync`.
 *
 * Each connection is independently optional. Only the providers for the
 * connections you actually configure are registered in the DI container —
 * a consumer attempting to inject an unconfigured token will fail with a
 * clear "no provider found" error at module init.
 *
 * At least one connection must be configured.
 *
 * `sockets` is the iovalkey client on the Socket.IO adapter's database, for live
 * topic frames and live presence (#1538).
 *
 * @example Gateway coordinator — cache and queue
 * ```typescript
 * RedisModule.forRootAsync({
 *   cache: {
 *     inject: [ConfigService],
 *     useFactory: (config: ConfigService) => config.getOrThrow('redis.cache'),
 *   },
 *   queue: {
 *     inject: [ConfigService],
 *     useFactory: (config: ConfigService) => config.getOrThrow('redis.queue'),
 *   },
 * });
 * ```
 *
 * @example Worker or gateway worker — all three, so `LiveEmitterModule` can publish live topic frames
 * ```typescript
 * RedisModule.forRootAsync({
 *   cache: {
 *     inject: [ConfigService],
 *     useFactory: (config: ConfigService) => config.getOrThrow('redis.cache'),
 *   },
 *   queue: {
 *     inject: [ConfigService],
 *     useFactory: (config: ConfigService) => config.getOrThrow('redis.queue'),
 *   },
 *   sockets: {
 *     inject: [ConfigService],
 *     useFactory: (config: ConfigService) => config.getOrThrow('redis.websocket'),
 *   },
 * });
 * ```
 */
export interface BgeRedisModuleAsyncOptions {
  cache?: BgeRedisAsyncConnectionOptions;
  queue?: BgeRedisAsyncConnectionOptions;

  /**
   * The sockets database, for a process that publishes live topic frames
   * without a Socket.IO server, for the api and any process that reads or
   * records a live topic's presence (#1538), and for every process role, which
   * publishes its server log through it (#876). A DataGateway configures none.
   */
  sockets?: BgeRedisAsyncConnectionOptions;
}
