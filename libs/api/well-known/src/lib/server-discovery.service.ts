import { AnalyticsRecipientsService } from '@bge/analytics-host';
import { PluginInventoryService } from '@bge/plugin';
import { serverVersion } from '@bge/version';
import { Injectable } from '@nestjs/common';
import { SERVER_DISCOVERY_SCHEMA_VERSION } from './constants';
import {
  AnalyticsRecipientDto,
  RunningServerPluginDto,
  ServerCoreAreasDto,
  ServerDiscoveryDto,
} from './dto/server-discovery.dto';

/** What signed-in server discovery needs to know about who is reading it. */
export interface ServerDiscoveryReader {
  readonly locale?: string;

  /** Whether the answer names the server version (#2018). */
  readonly seesServerVersion: boolean;
}

/**
 * Builds signed-in server discovery (#78): the server version (#2018), the
 * core areas the server offers, the plugins running on it at server scope, and
 * who receives analytics events from it (#49). The version is fixed when the
 * server is built. The rest is worked out from the server's state on every
 * read; nothing here is cached, so a plugin switched off is gone from the next
 * answer.
 */
@Injectable()
export class ServerDiscoveryService {
  constructor(
    private readonly inventory: PluginInventoryService,
    private readonly analyticsRecipients: AnalyticsRecipientsService,
  ) {}

  async getServerDiscovery({ locale, seesServerVersion }: ServerDiscoveryReader): Promise<ServerDiscoveryDto> {
    const running = await this.inventory.listRunningOnServer(locale);

    const dto = new ServerDiscoveryDto();
    dto.discoverySchemaVersion = SERVER_DISCOVERY_SCHEMA_VERSION;

    // Left out for a reader who may not see it, and for everyone before the
    // first release, when there is no version to show (#2018).
    const version = seesServerVersion ? serverVersion() : undefined;
    if (version !== undefined) {
      dto.serverVersion = version;
    }

    dto.coreAreas = this.coreAreas();
    dto.serverPlugins = running.map((plugin) => {
      const entry = new RunningServerPluginDto();
      entry.slug = plugin.slug;
      entry.category = plugin.category;
      entry.displayName = plugin.displayName;

      return entry;
    });

    const recipients = this.analyticsRecipients.among(running).map((recipient) => {
      const entry = new AnalyticsRecipientDto();
      entry.id = recipient.id;
      entry.displayName = recipient.displayName;
      entry.recipientPrivacyPolicyUrl = recipient.recipientPrivacyPolicyUrl;

      return entry;
    });

    // Left out, not empty: a client reads an absent key as analytics off.
    if (recipients.length > 0) {
      dto.analyticsRecipients = recipients;
    }

    return dto;
  }

  /**
   * The core areas, each decided by the server and never by an admin switch.
   * The three below always ship today, so each is `true`. An area whose
   * answer depends on the server's state, such as push notifications once
   * they ship (#186), resolves that state here.
   */
  private coreAreas(): ServerCoreAreasDto {
    const coreAreas = new ServerCoreAreasDto();
    coreAreas.households = true;
    coreAreas.events = true;
    coreAreas.friendships = true;

    return coreAreas;
  }
}
