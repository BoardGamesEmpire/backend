import { AuditContextModule } from '@bge/actor-context';
import {
  ActorAuthGuard,
  ActorContextTransportModule,
  HttpActorMiddleware,
  LocaleResolutionMiddleware,
} from '@bge/actor-context-transport';
import { AnalyticsModule } from '@bge/analytics';
import { ApiKeyModule } from '@bge/api-key';
import { AuditLogApiModule } from '@bge/audit-log';
import { AuthModule } from '@bge/auth';
import { GatewayCoordinatorClientModule } from '@bge/coordinator';
import { DataGatewayModule } from '@bge/data-gateway';
import { DatabaseModule } from '@bge/database';
import { EventModule } from '@bge/event';
import { FeedbackModule } from '@bge/feedback';
import { FriendshipModule } from '@bge/friendship';
import { GameModule } from '@bge/game';
import { GameCollectionModule } from '@bge/game-collection';
import { GameImportProducerModule } from '@bge/game-import';
import { GameSearchModule } from '@bge/game-search';
import { GatewayConfigEventsModule } from '@bge/gateway-registry';
import { HealthModule } from '@bge/health';
import { HomeLayoutModule } from '@bge/home-layout';
import { HouseholdModule } from '@bge/household';
import {
  I18nConfigModule,
  I18nExceptionFilter,
  I18nResponseInterceptor,
  UnknownErrorFilter,
  WITHHELD_REQUEST_ADDRESS,
} from '@bge/i18n';
import { LanguageModule } from '@bge/language';
import { ListModule } from '@bge/list';
import { buildLastSegmentWithholder } from '@bge/logger';
import { MediaModule } from '@bge/media';
import { MetricsModule } from '@bge/metrics';
import { NotificationsModule } from '@bge/notifications';
import { createBullMQTelemetry, DbPoolMetricsRecorderModule } from '@bge/otel';
import { PartyInviteModule } from '@bge/party-invite';
import { PermissionCatalogModule } from '@bge/permission-catalog';
import { AbilityContextMiddleware, PermissionsModule } from '@bge/permissions';
import { PluginModule } from '@bge/plugin';
import { PluginsApiModule } from '@bge/plugins';
import { ProductModule } from '@bge/product';
import { FeedbackQueueProducerModule } from '@bge/queue-feedback';
import { WebhookQueueProducerModule } from '@bge/queue-webhooks';
import { QuotasModule } from '@bge/quotas';
import type { Redis } from '@bge/redis';
import { CACHE_REDIS_CLIENT, createCacheModuleStore, QUEUE_REDIS_CLIENT, RedisModule } from '@bge/redis';
import { SafeHttpModule } from '@bge/safe-http';
import { SecureHttpModule } from '@bge/secure-http';
import { ServerLogsModule } from '@bge/server-logs';
import { StoreModule } from '@bge/store';
import { PrivacyPolicyModule, SystemSettingsModule } from '@bge/system-settings';
import { UpstreamAccountModule } from '@bge/upstream-account';
import { UserModule } from '@bge/user';
import { WebhookSubscriptionModule } from '@bge/webhook-subscription';
import { WellKnownModule } from '@bge/well-known';
import { BullModule } from '@nestjs/bullmq';
import { CacheModule } from '@nestjs/cache-manager';
import { MiddlewareConsumer, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import type { RedisClient } from 'bullmq';
import type { Request } from 'express';
import { ClsMiddleware, ClsModule } from 'nestjs-cls';
import { I18nValidationExceptionFilter } from 'nestjs-i18n';
import { LoggerModule } from 'nestjs-pino';
import * as crypto from 'node:crypto';
import { API_CACHE_NAMESPACE, configModuleOptions } from './configuration';
import { WsFrameScope } from './gateways/base/ws-frame-scope';
import { WsTranslator } from './gateways/base/ws-translator';
import { GameSearchGateway } from './gateways/game/search.gateway';
import { LiveModule } from './gateways/live/live.module';
import { UnreadablePathMiddleware } from './http/unreadable-path.middleware';
import { AccountDeletedInterceptor } from './interceptors/account-deleted.interceptor';
import { TransactionDeadlockInterceptor } from './interceptors/transaction-deadlock.interceptor';
import { UserAwareCacheInterceptor } from './interceptors/user-aware-cache.interceptor';
import { baseLogger } from './lib/logger';
import { PATHS_WITHOUT_LAST_SEGMENT, requestSerializer } from './lib/paths-without-query';
import { RateLimitGuard } from './lib/rate-limit.guard';
import { RedisThrottlerStorage } from './lib/redis-throttler.storage';
import { createThrottlers } from './lib/throttlers';
import { apiPluginModuleOptions } from './plugin-module.options';

@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions),

    EventEmitterModule.forRoot({
      global: true,
      wildcard: false,
      delimiter: '.',
      verboseMemoryLeak: true,
    }),

    // Drives the SafeHttpPolicyService periodic-refresh backstop (@Interval).
    // Redis pub/sub handles immediate updates; this catches any message missed
    // during a transient Redis disconnect.
    ScheduleModule.forRoot(),

    // Rate limiting; see `createThrottlers` for the tiers and their units, and
    // `RedisThrottlerStorage` for why the counters are shared rather than
    // per-process (#341).
    //
    // `CACHE_REDIS_CLIENT` comes from `RedisModule`, registered BELOW this line.
    // Order in this array does not decide resolution order — the module is
    // global and Nest resolves the provider graph by dependency — but the
    // reading order is misleading enough to be worth saying so.
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, CACHE_REDIS_CLIENT],
      useFactory: (config: ConfigService, cache: Redis) => ({
        throttlers: createThrottlers(config),
        storage: new RedisThrottlerStorage(cache),
      }),
    }),

    DatabaseModule,
    DbPoolMetricsRecorderModule,
    SecureHttpModule,

    // Shared Redis clients (iovalkey). Owns the lifecycle of the cache, queue
    // and sockets connections used across the application.
    RedisModule.forRootAsync({
      cache: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.cache'),
      },
      queue: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.queue'),
      },
      // The sockets database, where live presence is written and read (#1538),
      // and the server's log records are published (#876).
      // The adapter's own node-redis connection stays with `RedisIoAdapter`.
      sockets: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.websocket'),
      },
    }),

    // Publishes this process's log records while someone follows them (#876).
    ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'api' }),

    CacheModule.registerAsync({
      isGlobal: true,
      inject: [CACHE_REDIS_CLIENT, ConfigService],
      useFactory: (cacheClient: Redis, configService: ConfigService) => ({
        stores: [createCacheModuleStore(cacheClient, API_CACHE_NAMESPACE)],
        ttl: configService.get<number>('cache.ttl'),
      }),
    }),

    // BullMQ root so this process can PRODUCE jobs. The feedback dispatcher
    // (FeedbackQueueProducerModule) enqueues delivery jobs when a report is
    // submitted here, and the webhook dispatcher (WebhookQueueProducerModule)
    // when a subscribed event fires; the worker consumes both. Telemetry
    // attaches at the root so producer spans participate in the queue-boundary
    // trace. Depends on the QUEUE_REDIS_CLIENT provided by RedisModule above.
    BullModule.forRootAsync({
      inject: [QUEUE_REDIS_CLIENT],
      useFactory: (queueClient: RedisClient) => ({
        connection: queueClient,
        telemetry: createBullMQTelemetry(),
      }),
    }),

    // Structured logging via pino, bridged to OpenTelemetry. `pinoHttp`
    // carries the OTel trace correlation mixin and conditionally
    // configures `pino-opentelemetry-transport` (active when
    // `OTEL_EXPORTER_OTLP_ENDPOINT` is set). The transport runs in a pino
    // worker thread and ships logs to the OTLP collector alongside spans.
    //
    // Uses `baseLogger` (not `bootstrapLogger`): the latter carries a
    // `component: 'bootstrap'` binding intended for pre-Nest log lines,
    // and passing it here would tag every runtime log as a bootstrap
    // log.
    //
    // The Steam sign-in return is logged by path alone: its query carries the
    // SteamID, which stays out of the logs because unlinking deletes it (#935).
    // A reaction's route is logged without its last segment, the emoji (#1548).
    // The same lists keep both out of the trace spans, from main.ts.
    LoggerModule.forRoot({
      forRoutes: ['*'],
      pinoHttp: {
        logger: baseLogger,
        serializers: {
          req: requestSerializer,
        },
      },
    }),

    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: false,
        generateId: true,
        idGenerator: (req: Request) => {
          // Node joins a repeated header into one string; only set-cookie arrives as an array.
          const requestId = req?.headers?.['x-request-id'];
          return (typeof requestId === 'string' && requestId) || crypto.randomUUID();
        },
      },
    }),

    // Gateway config events — depends on the global CACHE_REDIS_CLIENT
    // provided by RedisModule. The service uses the shared cache connection
    // for publishing and duplicates it internally for the subscriber side.
    GatewayConfigEventsModule,

    ActorContextTransportModule,
    AuditContextModule,

    // i18n — global I18nService + en catalog + locale resolution services.
    // The request locale is resolved by LocaleResolutionMiddleware (below)
    // and read back from CLS by the ClsLocaleResolver this module registers.
    // Worker wiring lands in #146.
    I18nConfigModule,

    // Feature modules
    // Analytics ingest: the events of users who agreed, passed to the
    // analytics sinks they named (#49).
    AnalyticsModule,
    // A user's own API keys: the permissions a new key may hold (#1417).
    ApiKeyModule,
    // Audit capture (onAny listener) + the admin read endpoint. The listener
    // registers in every event-emitting process; this app additionally mounts
    // the HTTP surface.
    AuditLogApiModule,
    AuthModule,
    DataGatewayModule,
    EventModule,
    FeedbackModule,
    // Feedback sink fan-out PRODUCER: listens for feedback.report.submitted
    // (emitted by FeedbackModule in this process) and enqueues one delivery job
    // per matching sink. The worker runs the consumer.
    FeedbackQueueProducerModule,
    FriendshipModule,
    GameCollectionModule,
    GameImportProducerModule,
    // Ahead of ProductModule, or `GET /products/:id` answers the product
    // search routes (#1574).
    GameSearchModule,
    GameModule,
    GatewayCoordinatorClientModule,
    HealthModule,
    // A user's own home layout and the server's default (#1830).
    HomeLayoutModule,
    HouseholdModule,
    LanguageModule,
    ListModule,
    // The live namespace (#1533). Global, so a feature module injects
    // LIVE_PUBLISHER knowing only @bge/live.
    LiveModule,
    MediaModule,
    MetricsModule,
    NotificationsModule,
    // The party routes under /invites, for every kind of invite (#742).
    PartyInviteModule,
    // The Owner's reads and edits of the permission catalog (#772).
    PermissionCatalogModule,
    PermissionsModule,

    // Plugin runtime (#59 Phase B), wired per #212: boot loader, per-plugin
    // contexts, config hot-reload (rides CACHE_REDIS_CLIENT, same tier as the
    // SafeHttpPolicy and gateway-config channels), and the lifecycle
    // provenance listener (onAny — independent of the emitter's `wildcard`
    // setting). Host prerequisites — global CLS, EventEmitterModule,
    // RedisModule, global DatabaseService, ScheduleModule — are all mounted
    // above. With zero installed plugins the boot pass is a clean no-op; a
    // missing root only surfaces per-plugin through the quarantine path.
    // It loads every plugin category but the data-gateway plugins, which the
    // coordinator loads and serves (#1083); the api installs, updates and
    // switches them, under the same plugins root.
    PluginModule.forRootAsync({
      inject: [ConfigService],
      useFactory: apiPluginModuleOptions,
    }),

    // HTTP surface over the plugin runtime (#59 Phase C4, slices #319–#323):
    // the domain-error → status filter now, consent-collection controllers as
    // the slices land.
    PluginsApiModule,

    PrivacyPolicyModule,
    QuotasModule,
    SafeHttpModule,
    ProductModule,
    StoreModule,
    SystemSettingsModule,
    // A user's own upstream accounts under users/me/upstream-accounts (#935).
    UpstreamAccountModule,
    UserModule,
    WebhookSubscriptionModule,
    // Webhook delivery PRODUCER: the onAny dispatcher that turns the Event
    // domain's and the household ownership transfer's webhook types, emitted in
    // this process, into queued deliveries. The worker runs the consumer.
    WebhookQueueProducerModule,
    WellKnownModule,
  ],
  controllers: [],
  providers: [
    // Keeps what the request log withholds out of the filters' line for a path
    // they can't decode (#1548).
    { provide: WITHHELD_REQUEST_ADDRESS, useValue: buildLastSegmentWithholder(PATHS_WITHOUT_LAST_SEGMENT) },

    // Nest evaluates global (APP_FILTER) filters in REVERSE registration
    // order and takes the first match, so the narrowest filter is declared
    // last. Do not reorder these three providers (locked by integration tests).

    // Last resort: answers everything that isn't an HttpException (a bug's
    // Error, a database outage) in the error envelope with catalog copy, where
    // Nest would answer in English with no `error` field (#527). Declared
    // FIRST so it is tried LAST.
    { provide: APP_FILTER, useClass: UnknownErrorFilter },

    // Global edge filter: translates exceptions carrying a `t()` key against
    // the request locale (#143), and sends every HttpException in the error
    // envelope, `{ statusCode, error, message, ...fields }` (#1260).
    { provide: APP_FILTER, useClass: I18nExceptionFilter },

    // Validation errors (#142). `I18nValidationException` extends
    // `HttpException`, so the HttpException filter above matches it too — this
    // filter must win, so it is declared AFTER I18nExceptionFilter and is the
    // first match for validation errors while that filter handles the rest.
    // `detailedErrors: false` reproduces the pre-i18n body exactly:
    // `{ statusCode, message: string[], error: 'Bad Request' }`.
    { provide: APP_FILTER, useValue: new I18nValidationExceptionFilter({ detailedErrors: false }) },

    // Global edge interceptor: the success-path counterpart to
    // I18nExceptionFilter. Translates `t()` markers embedded in success response
    // bodies against the request locale (#144). Declared FIRST so it is the
    // OUTERMOST interceptor — its response transform runs last on the way out,
    // i.e. after UserAwareCacheInterceptor. The cache therefore stores the
    // locale-independent markers and this interceptor renders them per request,
    // so a cache hit is never pinned to the locale that first populated it.
    { provide: APP_INTERCEPTOR, useClass: I18nResponseInterceptor },

    // Renders a Postgres deadlock as a typed, retryable 409 rather than a bare
    // 500 (#398). Declared just inside I18nResponseInterceptor so the marker it
    // throws is still translated at the edge, and outside everything below so a
    // deadlock raised by any service on any route is converted exactly once.
    { provide: APP_INTERCEPTOR, useClass: TransactionDeadlockInterceptor },

    // Answers a write whose own actor's account was deleted while it ran with
    // 401 ACCOUNT_DELETED rather than a bare 500 (#1824). Beside the deadlock's,
    // for the same reasons; the two answer different errors, so their order
    // doesn't matter.
    { provide: APP_INTERCEPTOR, useClass: AccountDeletedInterceptor },

    // Caches only the routes marked `@CacheResponse()` (#530).
    {
      provide: APP_INTERCEPTOR,
      useClass: UserAwareCacheInterceptor,
    },

    // Global guards
    // The throttler tiers, refusing with a coded 429 in catalog copy (#527).
    {
      provide: APP_GUARD,
      useClass: RateLimitGuard,
    },
    // Authenticates from the actor HttpActorMiddleware resolved, so an API
    // key passes as a session does (#529). better-auth's own AuthGuard is
    // switched off in AuthModule.
    {
      provide: APP_GUARD,
      useClass: ActorAuthGuard,
    },

    // WS Gateways
    WsFrameScope,
    WsTranslator,
    GameSearchGateway,
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    // Order matters: HttpActorMiddleware populates the CLS actor;
    // LocaleResolutionMiddleware reads that actor (stored language
    // preference) to resolve and store the request locale;
    // UnreadablePathMiddleware refuses a NUL in the path, and runs after the
    // locale so its answer is in the request's language, but before
    // everything that reads a path parameter; and AbilityContextMiddleware
    // reads the actor to resolve and prime the per-request ability array. All
    // run before guards, so PoliciesGuard (which reads the primed abilities
    // via AbilityService) sees them — and guard-thrown errors already carry a
    // resolved locale (#142/#143).
    consumer
      .apply(
        ClsMiddleware,
        HttpActorMiddleware,
        LocaleResolutionMiddleware,
        UnreadablePathMiddleware,
        AbilityContextMiddleware,
      )
      .forRoutes('*');
  }
}
