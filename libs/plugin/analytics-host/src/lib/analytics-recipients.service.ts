import { PluginCategory } from '@bge/database';
import type { RunningServerPlugin } from '@bge/plugin';
import { formatOutboundHost, outboundHostsOf, PluginConfigService, PluginInstanceRegistry } from '@bge/plugin';
import type { AnalyticsSink } from '@boardgamesempire/plugin-contract';
import { readAnalyticsSink } from '@boardgamesempire/plugin-contract';
import { Injectable, Logger } from '@nestjs/common';
import { analyticsRecipientId } from './analytics-recipient-id';
import { AnalyticsSinkScope } from './analytics-sink-scope';

/** What a sink's plugin sees as its trigger while the server reads its members. */
const READ_REASON = 'analytics-recipients';

/** A running analytics sink, as users are asked about it and as a batch reaches it. */
export interface AnalyticsRecipient {
  readonly displayName: string;
  readonly id: string;
  readonly pluginId: string;
  readonly recipientPrivacyPolicyUrl: string | null;
  readonly sink: Pick<AnalyticsSink, 'deliver'>;
  readonly slug: string;
}

/**
 * Turns the plugins running on the server into analytics recipients (#49), on
 * each call: a plugin switched off since the last one is gone from this one.
 */
@Injectable()
export class AnalyticsRecipientsService {
  private readonly logger = new Logger(AnalyticsRecipientsService.name);

  /** The sinks left out and already warned about, by slug, until they read well again. */
  private readonly leftOut = new Set<string>();

  constructor(
    private readonly registry: PluginInstanceRegistry,
    private readonly config: PluginConfigService,
    private readonly sinkScope: AnalyticsSinkScope,
  ) {}

  /**
   * The analytics recipients among `running`, in its order: each analytics
   * sink this process has loaded, with hosts to derive its id from. One with
   * no host to reach has nothing to derive it from, and could send nothing
   * anywhere, so it isn't offered to users (#1293).
   */
  among(running: readonly RunningServerPlugin[]): AnalyticsRecipient[] {
    return running.flatMap(({ category, displayName, slug }) => {
      if (category !== PluginCategory.AnalyticsSink) {
        return [];
      }

      const loaded = this.registry.get(slug);

      if (loaded === undefined) {
        return [];
      }

      // The loaded manifest, not the stored one: it is the code running. The
      // settings are the ones that code reads now, so a sink pointed at
      // another host is another recipient at once (#1293).
      const hosts = outboundHostsOf(loaded.manifest, this.config.snapshotFor(slug)).map(formatOutboundHost);

      if (hosts.length === 0) {
        return [];
      }

      // Checked again on each call: the address is read from the plugin every
      // time, so it can throw or turn invalid after the load accepted it.
      const reading = this.sinkScope.run(loaded.pluginId, READ_REASON, () => readAnalyticsSink(loaded.instance));

      if (reading === null) {
        this.warnLeftOut(slug);

        return [];
      }

      this.leftOut.delete(slug);

      return [
        {
          displayName,
          id: analyticsRecipientId(slug, hosts),
          pluginId: loaded.pluginId,
          recipientPrivacyPolicyUrl: reading.recipientPrivacyPolicyUrl,
          sink: reading.sink,
          slug,
        },
      ];
    });
  }

  /** Once, not on every discovery read and batch while it stays that way. */
  private warnLeftOut(slug: string): void {
    if (this.leftOut.has(slug)) {
      return;
    }

    this.leftOut.add(slug);
    this.logger.warn(
      `Analytics sink '${slug}' is left out of the recipients: it no longer has a deliver function and a valid recipientPrivacyPolicyUrl; logged once until it recovers`,
    );
  }
}
