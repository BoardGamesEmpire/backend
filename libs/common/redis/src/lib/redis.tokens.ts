/**
 * Injection token for the shared cache Redis client.
 *
 * Used by:
 *   - `CacheModule` (via @keyv/valkey adapter)
 *   - better-auth's storage (`createRedisAuthStorage` in `@bge/auth`), a
 *     store of its own that raises failed calls (#640)
 *   - `RedisThrottlerStorage` (rate-limit counters, `bge:throttle:*`)
 *   - `GatewayConfigEventsModule` (pub/sub on the same logical database)
 *   - `HealthModule` (Redis health indicator)
 *
 * Connects to the database configured by `redis.cache` (env: REDIS_DATABASE).
 *
 * Only registered if `RedisModule.forRootAsync` was configured with a `cache`
 * connection. Injecting this token when cache was not configured produces a
 * standard NestJS "no provider found" error at module init.
 *
 * @see docs/REDIS.md
 */
export const CACHE_REDIS_CLIENT = Symbol('CACHE_REDIS_CLIENT');

/**
 * Injection token for the shared BullMQ producer Redis client.
 *
 * Passed to BullMQ `Queue` and `FlowProducer` constructors. Workers always
 * create their own additional blocking connection (BRPOP) regardless — that
 * connection is not, and cannot be, shared.
 *
 * Configured with `maxRetriesPerRequest: null` as required by BullMQ.
 *
 * Connects to the database configured by `redis.queue` (env: REDIS_BULLMQ_DATABASE).
 *
 * Only registered if `RedisModule.forRootAsync` was configured with a `queue`
 * connection. Injecting this token when queue was not configured produces a
 * standard NestJS "no provider found" error at module init.
 *
 * @see docs/REDIS.md
 */
export const QUEUE_REDIS_CLIENT = Symbol('QUEUE_REDIS_CLIENT');

/**
 * Injection token for the iovalkey client on the sockets database, the one the
 * Socket.IO adapter's Redis stream lives in (#1538).
 *
 * Used by:
 *   - `LiveEmitterModule` (`@bge/live-emitter`), whose publisher writes live
 *     topic frames to that stream from the worker processes
 *   - live presence (`LivePresenceModule`, `LiveEmitterModule`): the api
 *     records which live topics its sockets follow, and any process reads
 *     whether a live topic has a follower (#1538)
 *   - server logs: every process role publishes its records on a pub/sub
 *     channel (`ServerLogsModule`), and the api subscribes on a duplicate of
 *     this client (#876)
 *
 * Not the adapter's connection: `@socket.io/redis-streams-adapter` takes a
 * node-redis client, which stays with `RedisIoAdapter` in the api.
 *
 * Connects to the database configured by `redis.websocket` (env:
 * REDIS_WEBSOCKET_*), with `maxRetriesPerRequest: 3` and a one-second command
 * timeout. A frame is a hint, and so is presence, so a call that can't reach
 * Redis, or that Redis doesn't answer, fails fast.
 *
 * Only registered if `RedisModule.forRootAsync` was configured with a `sockets`
 * connection.
 *
 * @see docs/REDIS.md
 */
export const SOCKETS_REDIS_CLIENT = Symbol('SOCKETS_REDIS_CLIENT');
