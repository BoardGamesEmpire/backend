import type { PluginRegistrySource } from '@bge/database';
import { DatabaseService } from '@bge/database';
import {
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PRISMA_RELEASE_CHANNEL_TO_MANIFEST,
} from '@bge/plugin';
import type { PluginReleaseChannelValue, RegistryEntry, RegistryRelease } from '@boardgamesempire/plugin-manifest';
import { entryChannels, offeredRelease, PLUGIN_RELEASE_CHANNELS } from '@boardgamesempire/plugin-manifest';
import { Injectable } from '@nestjs/common';
import { PluginRegistryClient } from './plugin-registry.client';
import {
  PluginRegistryEntryNotFoundError,
  PluginRegistryReleaseNotOfferedError,
  PluginRegistrySourceNotFoundError,
} from './registry.errors';

/** One entry of a browse (#1097). */
export interface RegistryBrowseEntry {
  /** Whether to show the official badge: the entry says it is official and its registry source is too. */
  readonly badge: boolean;

  /** The release channels the entry has releases on, enabled or not, stable first. */
  readonly channels: PluginReleaseChannelValue[];

  readonly entry: RegistryEntry;

  /** The newest release on an enabled channel, or null when the entry has none. */
  readonly offered: { readonly channel: PluginReleaseChannelValue; readonly release: RegistryRelease } | null;
}

/** What browsing a registry shows: every valid entry, each with what it offers (#1097). */
export interface RegistryBrowse {
  readonly enabledChannels: PluginReleaseChannelValue[];
  readonly entries: RegistryBrowseEntry[];
  readonly source: PluginRegistrySource;
}

/** The release an install from an entry fetches (#1097). */
export interface ResolvedRegistryRelease {
  readonly channel: PluginReleaseChannelValue;
  readonly registrySlug: string;
  readonly release: RegistryRelease;
  readonly slug: string;
}

/**
 * Looks up plugin registries and their entries (#1097): the registry sources
 * a server has, a registry's entries as a server admin may install them, and
 * the one release an install from an entry names.
 *
 * Every public method but `resolveRelease` checks `isServerAdmin` first, the
 * way the artifact receiver does, so anyone else triggers no read and no
 * fetch. `resolveRelease` is the receiver's to call, after the receiver has
 * checked the actor itself, so it leaves that check to its caller rather than
 * making it twice.
 *
 * The enabled release channels are read fresh on each call: the server holds
 * no copy of the index or of the setting.
 */
@Injectable()
export class PluginRegistryCatalog {
  constructor(
    private readonly client: PluginRegistryClient,
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
  ) {}

  /** Every registry source, the official one first. */
  async listSources(actorId: string): Promise<PluginRegistrySource[]> {
    await this.assertServerAdmin(actorId);

    return this.db.pluginRegistrySource.findMany({ orderBy: [{ official: 'desc' }, { name: 'asc' }] });
  }

  /** The registry's entries, each with the release this server would offer. */
  async browse(registrySlug: string, actorId: string): Promise<RegistryBrowse> {
    await this.assertServerAdmin(actorId);

    const source = await this.findSource(registrySlug);
    const enabledChannels = await this.enabledChannels();
    const enabled = new Set(enabledChannels);
    // The fetch wrote its outcome on the row and hands the row back, so the
    // answer shows this attempt's outcome, not the last attempt's.
    const { index, source: fetched } = await this.client.fetchIndex(source);

    return {
      source: fetched,
      enabledChannels,
      entries: index.entries.map((entry) => ({
        entry,
        badge: entry.official && fetched.official,
        offered: offeredRelease(entry, enabled),
        channels: entryChannels(entry),
      })),
    };
  }

  /**
   * The release of `slug` at `version`, when the registry lists it on an
   * enabled release channel. Not the newest: staging accepts any version but
   * the active one (#1096), so an older release on an enabled channel is
   * installable too. Stable wins when two enabled channels carry the version.
   */
  async resolveRelease(registrySlug: string, slug: string, version: string): Promise<ResolvedRegistryRelease> {
    const source = await this.findSource(registrySlug);
    const enabledChannels = await this.enabledChannels();
    const enabled = new Set(enabledChannels);
    const { index } = await this.client.fetchIndex(source);

    const entry = index.entries.find((candidate) => candidate.slug === slug);
    if (entry === undefined) {
      throw new PluginRegistryEntryNotFoundError(registrySlug, slug);
    }

    for (const channel of PLUGIN_RELEASE_CHANNELS) {
      const release = entry.releases[channel];

      if (enabled.has(channel) && release !== undefined && release.version === version) {
        return { registrySlug, slug, channel, release };
      }
    }

    throw new PluginRegistryReleaseNotOfferedError(
      registrySlug,
      slug,
      version,
      offeredRelease(entry, enabled)?.release.version ?? null,
    );
  }

  private async assertServerAdmin(actorId: string): Promise<void> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }
  }

  private async findSource(registrySlug: string): Promise<PluginRegistrySource> {
    const source = await this.db.pluginRegistrySource.findUnique({ where: { slug: registrySlug } });

    if (source === null) {
      throw new PluginRegistrySourceNotFoundError(registrySlug);
    }

    return source;
  }

  /** The release channels the server accepts, as manifest values in `PLUGIN_RELEASE_CHANNELS` order. */
  private async enabledChannels(): Promise<PluginReleaseChannelValue[]> {
    const { pluginReleaseChannels } = await this.db.systemSetting.findUniqueOrThrow({
      where: { singleton: true },
      select: { pluginReleaseChannels: true },
    });
    const enabled = new Set(pluginReleaseChannels.map((channel) => PRISMA_RELEASE_CHANNEL_TO_MANIFEST[channel]));

    return PLUGIN_RELEASE_CHANNELS.filter((channel) => enabled.has(channel));
  }
}
