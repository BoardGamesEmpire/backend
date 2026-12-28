import type { Plugin } from '@bge/database';
import { DatabaseService, NotificationType } from '@bge/database';
import { logFailure } from '@bge/logger';
import { findServerAdminIds, NotificationsService } from '@bge/notifications-service';
import type { PluginModuleOptions } from '@bge/plugin';
import { MODULE_OPTIONS_TOKEN } from '@bge/plugin';
import { resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { UpdateCandidate } from './select-update';
import { storedManifestOf } from './stored-manifest-of';

/**
 * Tells the server admins that an update check found a release which says it
 * fixes a security problem (#1099). Each is told once of one advisory's text
 * for a plugin, whether they have read it or not, however many later versions
 * repeat it.
 *
 * The repeat check reads the database, so it holds across processes. It is a
 * read before the write, not a lock: two checks of one plugin that each save a
 * result within one another's few queries could each send a copy.
 *
 * It's called after the result is saved, so it never rejects: it logs its own
 * failure. Every check that finds the release calls it, changed or not, so the
 * next check tells a server admin this one couldn't, or one added since.
 */
@Injectable()
export class PluginAdvisoryNotifier {
  private readonly logger = new Logger(PluginAdvisoryNotifier.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /** Does nothing for a release with no security advisory. */
  async notify(plugin: Plugin, found: UpdateCandidate): Promise<void> {
    const { securityAdvisory, version } = found.release;
    if (securityAdvisory === undefined) {
      return;
    }

    const { slug } = plugin;

    try {
      const adminIds = await findServerAdminIds(this.db);
      if (adminIds.length === 0) {
        this.logger.warn(`No server admins to tell of a security advisory for plugin '${slug}'`);
        return;
      }

      // Scoped to the server admins' ids so the query enters through the
      // leading column of the (userId, read, createdAt) index instead of
      // scanning the whole notifications table for the JSON payload match.
      const told = await this.db.notification.findMany({
        where: {
          userId: { in: adminIds },
          type: NotificationType.PluginSecurityAdvisory,
          AND: [
            { payload: { path: ['pluginSlug'], equals: slug } },
            { payload: { path: ['securityAdvisory'], equals: securityAdvisory } },
          ],
        },
        select: { userId: true },
      });
      const alreadyTold = new Set(told.map((notification) => notification.userId));
      const toTell = adminIds.filter((userId) => !alreadyTold.has(userId));
      if (toTell.length === 0) {
        return;
      }

      const pluginName = this.displayNameOf(plugin);

      await this.notifications.createMany(
        toTell.map((userId) => ({
          userId,
          type: NotificationType.PluginSecurityAdvisory,
          payload: { pluginSlug: slug, pluginName, version, securityAdvisory },
        })),
      );

      this.logger.log(`Told ${toTell.length} server admin(s) of a security advisory for plugin '${slug}'`);
    } catch (err) {
      logFailure(this.logger, `Failed to tell the server admins of a security advisory for plugin '${slug}'`, err);
    }
  }

  /**
   * In the server's default locale: a notification's message is worked out
   * without its reader's locale (#1645). The slug stands in for a manifest
   * that can't be read, since a registry can still offer a fix for it.
   */
  private displayNameOf(plugin: Plugin): string {
    const manifest = storedManifestOf(plugin, this.options);
    const { defaultLocale } = this.options;

    return manifest === null
      ? plugin.slug
      : resolveLocalizedString(manifest.displayName, { locale: defaultLocale, defaultLocale });
  }
}
