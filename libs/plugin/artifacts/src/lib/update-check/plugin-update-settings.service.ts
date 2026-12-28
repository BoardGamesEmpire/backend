import type { Plugin, PluginReleaseChannel } from '@bge/database';
import { DatabaseService, Prisma } from '@bge/database';
import {
  CLEARED_UPDATE_CHECK_RESULT,
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PluginLifecycleNotFoundError,
  PluginLifecycleTombstonedError,
} from '@bge/plugin';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { inStoredOrder, sameChannels } from './accepted-channels';
import { loadLivingPlugin } from './load-living-plugin';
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
   * applies to it; empty adds none. A change clears what the last check found,
   * which may not be on a channel accepted now, so the plugin is due again. A
   * set that is already stored writes nothing and announces nothing.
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
    const next = inStoredOrder(channels);

    return this.change(actorId, slug, (stored) =>
      sameChannels(next, stored.extraReleaseChannels)
        ? null
        : { extraReleaseChannels: next, ...CLEARED_UPDATE_CHECK_RESULT },
    );
  }

  /**
   * Switches the scheduled update check on or off. What the last check found
   * stays; "check now" works either way. A switch that is already as asked
   * writes nothing and announces nothing.
   */
  async setUpdateCheckEnabled({
    actorId,
    slug,
    enabled,
  }: {
    actorId: string;
    enabled: boolean;
    slug: string;
  }): Promise<Plugin> {
    return this.change(actorId, slug, (stored) =>
      stored.updateCheckEnabled === enabled ? null : { updateCheckEnabled: enabled },
    );
  }

  /**
   * One settings change: `dataOf` answers what to write over the row as locked,
   * or `null` when it already says that. Announced once, after commit.
   */
  private async change(
    actorId: string,
    slug: string,
    dataOf: (stored: Plugin) => Prisma.PluginUpdateManyMutationInput | null,
  ): Promise<Plugin> {
    const initiatedAt = new Date();
    await this.assertServerAdmin(actorId);
    const plugin = await loadLivingPlugin(this.db, slug);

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

      const data = dataOf(stored);
      if (data === null) {
        return { before: stored, after: null };
      }

      // The lock holds the row with `uninstalledAt` NULL until commit, so the
      // guard can't miss; it states the invariant the write relies on.
      await tx.plugin.updateMany({ where: { id: plugin.id, uninstalledAt: null }, data });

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
}
