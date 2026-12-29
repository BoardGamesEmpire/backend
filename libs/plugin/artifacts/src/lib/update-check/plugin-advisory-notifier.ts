import type { Plugin, Prisma } from '@bge/database';
import { DatabaseService, NotificationType } from '@bge/database';
import { logFailure } from '@bge/logger';
import { findServerAdminIds, NotificationsService } from '@bge/notifications-service';
import type { KnownAdvisory, PluginModuleOptions } from '@bge/plugin';
import { MODULE_OPTIONS_TOKEN } from '@bge/plugin';
import { isCanonicalVersion, isNewerVersion, resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { storedManifestOf } from './stored-manifest-of';

/** The version a stored notification names, or `null` when it can't be read. */
const versionToldIn = (payload: Prisma.JsonValue): string | null => {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const { version } = payload;

  return typeof version === 'string' && isCanonicalVersion(version) ? version : null;
};

const textToldIn = (payload: Prisma.JsonValue): unknown =>
  payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload['securityAdvisory'] : undefined;

/**
 * Tells the server admins of the releases an update check found that say they
 * fix a security problem (#1099), offered or not. Each is told once of one
 * advisory's text for a plugin, whether they have read it or not, however many
 * later versions repeat it, for as long as the version they were told of is
 * newer than the plugin's. Once that fix is installed, or the plugin is
 * installed again, the same words are about a problem the plugin still has, and
 * are told again: many fixes say no more than "fixes a security problem".
 *
 * The repeat check reads the database, so it holds across processes. It is a
 * read before the write, not a lock: two checks of one plugin that each save a
 * result within one another's few queries could each send a copy.
 *
 * It's called after the result is saved, so it never rejects: it logs its own
 * failure. Every check that finds an advisory calls it, changed or not, so the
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

  /** `advisories` are newest release first, so one text on two releases is told with the newer. */
  async notify(plugin: Plugin, advisories: readonly KnownAdvisory[]): Promise<void> {
    if (advisories.length === 0) {
      return;
    }

    const { slug } = plugin;

    try {
      const adminIds = await findServerAdminIds(this.db);
      if (adminIds.length === 0) {
        this.logger.warn(`No server admins to tell of a security advisory for plugin '${slug}'`);
        return;
      }

      const byText = new Map<string, KnownAdvisory>();
      for (const advisory of advisories) {
        if (!byText.has(advisory.securityAdvisory)) {
          byText.set(advisory.securityAdvisory, advisory);
        }
      }

      const told = await this.toldOf(plugin, adminIds, [...byText.keys()]);
      const pluginName = this.displayNameOf(plugin);
      const rows = [...byText.values()].flatMap(({ securityAdvisory, version }) =>
        adminIds
          .filter((userId) => !told.some((row) => row.userId === userId && row.securityAdvisory === securityAdvisory))
          .map((userId) => ({
            userId,
            type: NotificationType.PluginSecurityAdvisory,
            payload: { pluginSlug: slug, pluginName, version, securityAdvisory },
          })),
      );
      if (rows.length === 0) {
        return;
      }

      await this.notifications.createMany(rows);

      const admins = new Set(rows.map(({ userId }) => userId)).size;
      this.logger.log(`Told ${admins} server admin(s) of a security advisory for plugin '${slug}'`);
    } catch (err) {
      logFailure(this.logger, `Failed to tell the server admins of a security advisory for plugin '${slug}'`, err);
    }
  }

  /** Who has been told which of these texts, about a fix this install of the plugin still lacks. */
  private async toldOf(
    plugin: Plugin,
    adminIds: string[],
    texts: readonly string[],
  ): Promise<{ readonly securityAdvisory: unknown; readonly userId: string }[]> {
    // Scoped to the server admins' ids so the query enters through the
    // leading column of the (userId, read, createdAt) index instead of
    // scanning the whole notifications table for the JSON payload match.
    const sent = await this.db.notification.findMany({
      where: {
        userId: { in: adminIds },
        type: NotificationType.PluginSecurityAdvisory,
        createdAt: { gte: plugin.installedAt },
        payload: { path: ['pluginSlug'], equals: plugin.slug },
        OR: texts.map((text) => ({ payload: { path: ['securityAdvisory'], equals: text } })),
      },
      select: { userId: true, payload: true },
    });

    return sent.flatMap(({ payload, userId }) => {
      const version = versionToldIn(payload);

      return version !== null && isNewerVersion(version, plugin.version)
        ? [{ userId, securityAdvisory: textToldIn(payload) }]
        : [];
    });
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
