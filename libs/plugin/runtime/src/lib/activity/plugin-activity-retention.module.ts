import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { Module } from '@nestjs/common';
import { PluginActivityRetentionService } from './plugin-activity-retention.service';

/**
 * Worker-only (mirrors `AuditRetentionModule`): hosts the hourly plugin
 * activity retention sweep (#67) so it runs in exactly one process. It leaves
 * out `PluginModule` on purpose, so the worker needs no `PluginModule` or its
 * options to delete rows. Requires the host to register ScheduleModule.forRoot()
 * and a global ClsModule, as the worker does. Import it from
 * `@bge/plugin/retention`, which keeps the rest of the runtime out of the worker.
 */
@Module({
  imports: [AuditContextModule, DatabaseModule],
  providers: [PluginActivityRetentionService],
  exports: [PluginActivityRetentionService],
})
export class PluginActivityRetentionModule {}
