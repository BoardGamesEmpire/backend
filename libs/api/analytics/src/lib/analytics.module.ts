import { AuditContextModule } from '@bge/actor-context';
import { AnalyticsHostModule } from '@bge/analytics-host';
import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';

/**
 * Analytics ingest (#49). No import for the controller's
 * `PluginInventoryService`: the plugin runtime is a global module, configured
 * once by the host's forRootAsync.
 */
@Module({
  imports: [AuditContextModule, AnalyticsHostModule],
  controllers: [AnalyticsController],
})
export class AnalyticsModule {}
