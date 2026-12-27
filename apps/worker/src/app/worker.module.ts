import { AuditContextModule } from '@bge/actor-context';
import { AuditLogModule, AuditRetentionModule } from '@bge/audit-log';
import { DatabaseModule } from '@bge/database';
import { ExtendedNetworkConsumerModule } from '@bge/friendship';
import { GameImportConsumerModule } from '@bge/game-import';
import { InviteExpirySweepModule } from '@bge/invites';
import { LiveEmitterModule } from '@bge/live-emitter';
import { MediaSweepModule } from '@bge/media';
import { BullMQQueueDepthRecorderModule, createBullMQTelemetry, DbPoolMetricsRecorderModule } from '@bge/otel';
import { PluginActivityRetentionModule } from '@bge/plugin/retention';
import { FeedbackQueueConsumerModule } from '@bge/queue-feedback';
import { MailQueueConsumerModule } from '@bge/queue-mail/consumer';
import { WebhookQueueConsumerModule, WebhookQueueProducerModule } from '@bge/queue-webhooks';
import { QUEUE_REDIS_CLIENT, RedisModule } from '@bge/redis';
import { ServerLogsModule } from '@bge/server-logs';
import { StorageModule } from '@bge/storage';
import { WebhooksModule } from '@bge/webhooks';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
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

    // Drives the SafeHttpPolicyService periodic-refresh backstop (@Interval).
    // The Redis pub/sub subscription handles immediate updates; this catches
    // any pub/sub message missed during a transient Redis disconnect.
    ScheduleModule.forRoot(),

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
    ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'worker' }),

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

    // Periodically drives bullmq-otel's queue depth gauge. Idle unless
    // metrics export is enabled.
    BullMQQueueDepthRecorderModule,

    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: false,
        generateId: true,
        idGenerator: () => crypto.randomUUID(),
      },
    }),

    DatabaseModule,
    DbPoolMetricsRecorderModule,
    StorageModule,

    // Provides AuditContextInternalService for the now actor-aware
    // GameImportProcessor; the global ClsModule.forRoot above satisfies its CLS
    // requirement (runWith establishes the context — no HTTP middleware needed).
    AuditContextModule,

    // Periodic hard-delete of rejected DirectUpload contributions past their
    // reclaim window (issue #58 sweep). Worker-only so it runs once.
    MediaSweepModule,

    // Audit capture (onAny listener) for MutationEvents emitted during job
    // processing, plus the retention sweep — worker-only (like MediaSweepModule)
    // so the @Interval runs in exactly one process.
    AuditLogModule,
    AuditRetentionModule,

    // Hourly delete of plugin activity buckets past their retention (#67).
    // Worker-only, so the sweep runs once.
    PluginActivityRetentionModule,

    // Periodic stamp of `Expired` on outstanding invites past their window
    // that nothing else stamped (#165). Worker-only for the same reason.
    InviteExpirySweepModule,

    // Keeps the extended network's table current: the rebuild each friendship
    // change queues from the API, and the full one at start and daily (#497).
    // Worker-only, so the @Interval runs here and not in the API.
    ExtendedNetworkConsumerModule,

    // Add more consumer modules here as the worker gains capabilities
    GameImportConsumerModule,
    WebhookQueueConsumerModule,

    // Feedback sink delivery CONSUMER: runs each (report, sink) job — resolves
    // the sink, invokes submit(), and records the FeedbackSubmission outcome.
    // The API produces these jobs (FeedbackQueueProducerModule).
    FeedbackQueueConsumerModule,

    // Outgoing mail CONSUMER (#654): the only process that connects to an SMTP
    // server. Reads the mail settings from the SystemSetting row per job. The
    // API produces these jobs (MailQueueProducerModule).
    MailQueueConsumerModule,

    // Webhook domain providers + delivery-queue PRODUCER. The import
    // processor emits game.game.imported.v1 / game.import.failed.v1 /
    // game.import-batch.completed.v1 in this process, so the onAny
    // dispatcher must run here for those events to fan out to
    // subscriptions. (This process also consumes the delivery queue via
    // WebhookQueueConsumerModule above — producer and consumer are
    // independent registrations of the same queue.)
    WebhooksModule,
    WebhookQueueProducerModule,
  ],
})
export class WorkerModule {}
