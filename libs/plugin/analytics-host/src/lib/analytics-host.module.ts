import { AuditContextModule } from '@bge/actor-context';
import { Module } from '@nestjs/common';
import { AnalyticsDeliveryService } from './analytics-delivery.service';
import { AnalyticsRecipientsService } from './analytics-recipients.service';
import { AnalyticsSinkScope } from './analytics-sink-scope';

/**
 * Analytics recipients and delivery to them (#49), for the api: discovery
 * names them and ingest delivers to them. A lib of its own under
 * `libs/plugin`, so those two feature libs share it without one importing the
 * other.
 *
 * No import for the `PluginInstanceRegistry` and `PluginConfigService` it
 * reads: the plugin runtime is a global module, configured once by the host's
 * forRootAsync, and importing `PluginModule` here would build a second one.
 */
@Module({
  imports: [AuditContextModule],
  providers: [AnalyticsDeliveryService, AnalyticsRecipientsService, AnalyticsSinkScope],
  exports: [AnalyticsDeliveryService, AnalyticsRecipientsService],
})
export class AnalyticsHostModule {}
