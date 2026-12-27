import type { DynamicModule } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { ServerLogFeed } from './server-log-feed';
import type { ServerLogsOptions } from './server-logs.options';
import { SERVER_LOGS_OPTIONS } from './server-logs.options';

/**
 * Publishes the process's log records while someone follows them (#876). Each
 * process role's root module registers it once, with its base logger. It needs
 * `SOCKETS_REDIS_CLIENT`, so the process configures `sockets` on
 * `RedisModule.forRootAsync`.
 *
 * Once per process: a second feed would find the log tap taken, and boot would
 * fail. One that has shut down leaves the tap free.
 */
@Module({})
export class ServerLogsModule {
  static forRoot(options: ServerLogsOptions): DynamicModule {
    return {
      module: ServerLogsModule,
      providers: [{ provide: SERVER_LOGS_OPTIONS, useValue: options }, ServerLogFeed],
    };
  }
}
