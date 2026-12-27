import { AuditContextModule } from '@bge/actor-context';
import { AuditLogModule } from '@bge/audit-log';
import { PluginGatewayRelayModule } from '@bge/coordinator';
import { DatabaseModule } from '@bge/database';
import { GameImportFetchModule } from '@bge/game-import';
import { GatewayRegistryModule, VocabularySectionConsumerModule } from '@bge/gateway-registry';
import { LiveEmitterModule } from '@bge/live-emitter';
import { BullMQQueueDepthRecorderModule, createBullMQTelemetry, DbPoolMetricsRecorderModule } from '@bge/otel';
import { WebhookQueueProducerModule } from '@bge/queue-webhooks';
import { QUEUE_REDIS_CLIENT, RedisModule } from '@bge/redis';
import { ServerLogsModule } from '@bge/server-logs';
import { WebhooksModule } from '@bge/webhooks';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import type { RedisClient } from 'bullmq';
import { ClsModule } from 'nestjs-cls';
import { LoggerModule } from 'nestjs-pino';
import * as crypto from 'node:crypto';
import { configModuleOptions } from './configuration';
import { baseLogger } from './lib/logger';

@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions),

    EventEmitterModule.forRoot({
      global: true,
      wildcard: false,
      delimiter: '.',
      verboseMemoryLeak: true,
    }),

    // Shared Redis clients (iovalkey via @bge/redis). Gateway-worker needs
    // both connections — cache for gateway registry pub/sub and the shared
    // permission-graph store (#786), queue for
    // BullMQ workers consuming import-fetch jobs.
    RedisModule.forRootAsync({
      cache: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.cache'),
      },
      queue: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.queue'),
      },
      sockets: {
        inject: [ConfigService],
        useFactory: (config: ConfigService) => config.getOrThrow('redis.websocket'),
      },
    }),

    // Publishes this process's log records while someone follows them (#876).
    ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'gateway-worker' }),

    // Publishes live topic frames, such as the import progress live topic,
    // through the sockets Redis stream the api's adapter reads: this process
    // has no Socket.IO server of its own (#1538).
    LiveEmitterModule,

    // BullMQ telemetry attaches at the root so every Worker registered
    // downstream inherits it. bullmq-otel handles trace context restoration
    // at the queue boundary — spans created during job processing become
    // children of the producer's span.
    BullModule.forRootAsync({
      inject: [QUEUE_REDIS_CLIENT],
      useFactory: (queueClient: RedisClient) => ({
        connection: queueClient,
        telemetry: createBullMQTelemetry(),
      }),
    }),

    // Structured logging via pino, bridged to OpenTelemetry. The transport
    // (configured by `buildOtelPinoOptions`) activates when
    // `OTEL_EXPORTER_OTLP_ENDPOINT` is set and ships logs alongside spans.
    LoggerModule.forRoot({
      pinoHttp: {
        logger: baseLogger,
      },
    }),

    // Periodically calls `queue.recordJobCountsMetric()` on every
    // discovered Queue. On the consumer side, the recorder will only
    // discover queues that have been registered locally via
    // `BullModule.registerQueue`; that's fine — depth is a per-Redis-key
    // property, not per-process.
    BullMQQueueDepthRecorderModule,

    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: false,
        generateId: true,
        idGenerator: () => crypto.randomUUID(),
      },
    }),

    // Actor-context CLS reader. The dispatcher reads the originating actor at
    // enqueue, so it must resolve AuditContextService here. @Global; ClsModule.forRoot
    // above satisfies its CLS requirement. Also the basis for #57 actor
    // propagation through import jobs, which this worker wants regardless.
    AuditContextModule,

    // Webhook domain providers (registry, signer, visibility). @Global, but must
    // be registered in this process for the dispatcher to resolve them.
    WebhooksModule,

    // Webhook delivery queue PRODUCER. Its onAny dispatcher runs in this process
    // so import-completion events emitted here fan out to subscriptions. Enqueues
    // to the shared delivery queue; the consumer lives in apps/worker.
    WebhookQueueProducerModule,

    // Audit capture (onAny listener) for MutationEvents emitted during
    // fetch-job processing — same fan-out rationale as the webhook dispatcher.
    AuditLogModule,

    DatabaseModule,
    DbPoolMetricsRecorderModule,

    GatewayRegistryModule,

    // The gateway registry's plugin driver source: a plugin DataGateway runs
    // in the coordinator, and this reaches it there over the gateway gRPC
    // protocol, at the coordinator's address (#1083).
    PluginGatewayRelayModule,

    // Runs the list jobs that load each DataGateway's vocabulary after its
    // interview (#718). The coordinator only queues them.
    VocabularySectionConsumerModule,

    GameImportFetchModule,
  ],
})
export class GatewayWorkerModule {}
