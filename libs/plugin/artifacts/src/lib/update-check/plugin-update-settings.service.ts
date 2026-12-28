import type { Plugin, PluginReleaseChannel } from '@bge/database';
import { DatabaseService, Prisma } from '@bge/database';
import {
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PluginLifecycleNotFoundError,
  PluginLifecycleTombstonedError,
} from '@bge/plugin';
import { PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { inStoredOrder, sameChannels } from './accepted-channels';
import type { PluginUpdateSettingsSnapshot } from './plugin-update-settings.events';
import { PluginUpdateSettingsChangedEvent } from './plugin-update-settings.events';

const snapshotOf = ({ extraReleaseChannels, id, slug, updateCheckEnabled }: Plugin): PluginUpdateSettingsSnapshot => ({
  id,
  slug,
  extraReleaseChannels,
  updateCheckEnabled,
});

/**
 * A server admin's settings for a plugin's updates (#1099). Every method checks
 * `isServerAdmin` before it reads anything, and announces each change it makes,
 * once, after it has committed.
 */
@Injectable()
export class PluginUpdateSettingsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Replaces the release channels the plugin accepts on top of the set that
   * applies to it; empty adds none. A set that is already stored writes nothing
   * and announces nothing.
   */
  async setExtraReleaseChannels({
    actorId,
    slug,
    channels,
  }: {
    actorId: string;
    channels: readonly PluginReleaseChannel[];
    slug: string;
  }): Promise<Plugin> {
    const initiatedAt = new Date();
    await this.assertServerAdmin(actorId);
    const plugin = await this.loadLiving(slug);
    const next = inStoredOrder(channels);

    const { before, after } = await this.db.$transaction(async (tx) => {
      // The lock makes two admins' changes to one plugin take turns, so each
      // event names the state it really replaced.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM plugins WHERE id = ${plugin.id} FOR NO KEY UPDATE`);
      const stored = await tx.plugin.findUnique({ where: { id: plugin.id } });
      if (stored === null) {
        throw new PluginLifecycleNotFoundError(plugin.slug);
      }

      if (stored.uninstalledAt !== null) {
        throw new PluginLifecycleTombstonedError(plugin.slug, stored.uninstalledAt);
      }

      if (sameChannels(next, stored.extraReleaseChannels)) {
        return { before: stored, after: null };
      }

      // The lock holds the row with `uninstalledAt` NULL until commit, so the
      // guard can't miss; it states the invariant the write relies on.
      await tx.plugin.updateMany({
        where: { id: plugin.id, uninstalledAt: null },
        data: { extraReleaseChannels: next },
      });

      return { before: stored, after: await tx.plugin.findUniqueOrThrow({ where: { id: plugin.id } }) };
    });

    if (after === null) {
      return before;
    }

    this.eventEmitter.emit(
      PluginUpdateSettingsChangedEvent.eventName,
      new PluginUpdateSettingsChangedEvent(snapshotOf(before), snapshotOf(after), initiatedAt),
    );

    return after;
  }

  private async assertServerAdmin(actorId: string): Promise<void> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }
  }

  private async loadLiving(slug: string): Promise<Plugin> {
    // A slug no plugin can have is not asked about: a caller outside HTTP
    // could send Postgres a NUL byte, which it refuses in text.
    const plugin = PLUGIN_SLUG_PATTERN.test(slug) ? await this.db.plugin.findUnique({ where: { slug } }) : null;

    if (plugin === null) {
      throw new PluginLifecycleNotFoundError(slug);
    }

    if (plugin.uninstalledAt !== null) {
      throw new PluginLifecycleTombstonedError(plugin.slug, plugin.uninstalledAt);
    }

    return plugin;
  }
}
