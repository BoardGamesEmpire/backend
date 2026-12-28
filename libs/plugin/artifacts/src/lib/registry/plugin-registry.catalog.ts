import type { PluginRegistrySource, PluginReleaseChannel, Prisma } from '@bge/database';
import { DatabaseService } from '@bge/database';
import { logFailure } from '@bge/logger';
import { PluginGrantAuthorityService, PluginInstallAuthorityError } from '@bge/plugin';
import type {
  ListedRelease,
  PluginReleaseChannelValue,
  RegistryEntry,
  RegistryIndex,
  RegistryRelease,
} from '@boardgamesempire/plugin-manifest';
import { listedReleases, offeredRelease, PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { channelsFor, toManifestChannels } from '../update-check/accepted-channels';
import { PluginRegistryClient } from './plugin-registry.client';
import type { PluginRegistryReadError } from './registry.errors';
import {
  PluginRegistryEntryNotFoundError,
  PluginRegistryReleaseNotOfferedError,
  PluginRegistrySourceDisabledError,
  PluginRegistrySourceNotFoundError,
} from './registry.errors';

/**
 * How many registries a read of every registry has open at once. Each keeps
 * its own time limit, so a hung registry delays the answer by that long at
 * most (#1101).
 */
const PLUGIN_REGISTRY_READ_CONCURRENCY = 8;

/**
 * The official registry first, then by name. An added registry chooses its own
 * name, so two can share one; the slug settles their order (#1101).
 */
const SOURCE_ORDER = [
  { official: 'desc' },
  { name: 'asc' },
  { slug: 'asc' },
] satisfies Prisma.PluginRegistrySourceOrderByWithRelationInput[];

/** One entry of a browse (#1097). */
export interface RegistryBrowseEntry {
  /** Whether to show the official badge: the entry says it is official and its registry source is too. */
  readonly badge: boolean;

  readonly entry: RegistryEntry;

  /** The channel of the newest release among the enabled ones, or null when there is none (#1101). */
  readonly newest: PluginReleaseChannelValue | null;

  /**
   * The entry's releases, stable first, each marked enabled or not (#1101). A
   * release is enabled when it can be installed, so one on an installed
   * plugin's extra release channel is enabled for that plugin (#1099).
   */
  readonly releases: ListedRelease[];
}

/** What browsing a registry shows: every valid entry, each with its releases (#1097). */
export interface RegistryBrowse {
  /**
   * The release channels enabled for this source: its own set, or the server's
   * (#1101). A plugin's extra channels are not among them (#1099).
   */
  readonly enabledChannels: PluginReleaseChannelValue[];

  readonly entries: RegistryBrowseEntry[];
  readonly source: PluginRegistrySource;
}

/** One registry in a read of every registry: what it offers, or why it could not be read (#1101). */
export type RegistryBrowseOutcome =
  | ({ readonly kind: 'read' } & RegistryBrowse)
  | {
      readonly enabledChannels: PluginReleaseChannelValue[];
      readonly error: PluginRegistryReadError;
      readonly kind: 'failed';
      readonly source: PluginRegistrySource;
    };

/** A registry that something came from, and that the server no longer takes anything new from (#1101). */
export interface RegistryOutOfUse {
  readonly registrySlug: string;
  readonly state: 'removed' | 'switched_off';
}

/** The release an install from an entry fetches (#1097). */
export interface ResolvedRegistryRelease {
  readonly channel: PluginReleaseChannelValue;
  readonly registrySlug: string;
  readonly release: RegistryRelease;
  readonly slug: string;
}

/** The extra release channels of the installed plugins, by registry and then by plugin slug (#1099). */
type ExtraChannels = ReadonlyMap<string, ReadonlyMap<string, readonly PluginReleaseChannel[]>>;

const toEntries = (
  index: RegistryIndex,
  source: PluginRegistrySource,
  enabledChannels: PluginReleaseChannelValue[],
  extraChannels: ExtraChannels,
): RegistryBrowseEntry[] => {
  const ofSource = extraChannels.get(source.slug);

  return index.entries.map((entry) => {
    // `enabledChannels` is already the set the registry's own settings give, so
    // the plugin's extras go on top of it (#1099).
    const enabled = new Set(channelsFor(null, enabledChannels, ofSource?.get(entry.slug)));

    return {
      entry,
      badge: entry.official && source.official,
      newest: offeredRelease(entry, enabled)?.channel ?? null,
      releases: listedReleases(entry, enabled),
    };
  });
};

/** What every registry shows together: only releases on enabled channels, and no entry without one (#1101). */
const enabledOnly = (entries: RegistryBrowseEntry[]): RegistryBrowseEntry[] =>
  entries
    .map((listed) => ({ ...listed, releases: listed.releases.filter((release) => release.enabled) }))
    .filter((listed) => listed.releases.length > 0);

/**
 * `Promise.all` over `items`, with no more than `limit` of them running at
 * once. Once one has thrown, no more are started (#1101).
 */
const mapWithLimit = async <T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = [];
  // One iterator for every worker, so each item is taken once.
  const queue = items.entries();
  let failed = false;
  const worker = async (): Promise<void> => {
    for (const [position, item] of queue) {
      results[position] = await run(item).catch((err: unknown) => {
        failed = true;
        throw err;
      });

      if (failed) {
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
};

/**
 * Looks up plugin registries and their entries (#1097): the registry sources
 * a server has, one registry's entries or every registry's (#1101), and the
 * one release an install from an entry names. It is the only reader of the
 * sources' indexes for browsing and installing.
 *
 * Every public method but `resolveRelease` and the two `outOfUse` reads checks
 * `isServerAdmin` first, the way the artifact receiver does, so anyone else
 * triggers no read and no fetch. `resolveRelease` is the receiver's to call,
 * after the receiver has checked the actor itself, so it leaves that check to
 * its caller rather than making it twice. The `outOfUse` reads fetch nothing,
 * and say something only about a registry the caller's own answer already names.
 *
 * The enabled release channels are read fresh on each call: the server holds
 * no copy of the index or of the setting.
 */
@Injectable()
export class PluginRegistryCatalog {
  private readonly logger = new Logger(PluginRegistryCatalog.name);

  constructor(
    private readonly client: PluginRegistryClient,
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
  ) {}

  /** Every registry source, the official one first. */
  async listSources(actorId: string): Promise<PluginRegistrySource[]> {
    await this.assertServerAdmin(actorId);

    return this.db.pluginRegistrySource.findMany({ orderBy: SOURCE_ORDER });
  }

  /**
   * One registry's entries with every release, those on channels that aren't
   * enabled too. A source that is switched off is read as well, so a server
   * admin can look before switching it on (#1101).
   */
  async browse(registrySlug: string, actorId: string): Promise<RegistryBrowse> {
    await this.assertServerAdmin(actorId);

    const source = await this.findSource(registrySlug);
    // The fetch wrote its outcome on the row and hands the row back, so the
    // answer shows this attempt's outcome, not the last attempt's. Its
    // channels come from that row too, which a server admin may have changed
    // while the index was read (#1101).
    const { index, source: fetched } = await this.client.fetchIndex(source);
    const enabledChannels = channelsFor(fetched, await this.serverChannels());
    const extraChannels = await this.extraChannels([fetched.slug]);

    return { source: fetched, enabledChannels, entries: toEntries(index, fetched, enabledChannels, extraChannels) };
  }

  /**
   * Every switched-on registry, the official one first, each with the releases
   * it offers on its enabled channels and on an installed plugin's extra ones
   * (#1099). A registry that can't be read is an outcome of its own and never
   * fails the call (#1101).
   */
  async browseAll(actorId: string): Promise<RegistryBrowseOutcome[]> {
    await this.assertServerAdmin(actorId);

    const sources = await this.db.pluginRegistrySource.findMany({
      where: { enabled: true },
      orderBy: SOURCE_ORDER,
    });
    const serverChannels = await this.serverChannels();
    const extraChannels = await this.extraChannels(sources.map((source) => source.slug));

    const read = async (source: PluginRegistrySource): Promise<RegistryBrowseOutcome | null> => {
      const outcome = await this.client.readSource(source);

      if (outcome.kind === 'removed') {
        return null;
      }

      // From the row the read handed back, as the answer's source is: a server
      // admin may have changed it while the index was read.
      const enabledChannels = channelsFor(outcome.source, serverChannels);

      if (outcome.kind === 'failed') {
        return { kind: 'failed', source: outcome.source, enabledChannels, error: outcome.error };
      }

      return {
        kind: 'read',
        source: outcome.source,
        enabledChannels,
        entries: enabledOnly(toEntries(outcome.index, outcome.source, enabledChannels, extraChannels)),
      };
    };

    const outcomes = await mapWithLimit(sources, PLUGIN_REGISTRY_READ_CONCURRENCY, read);

    // One switched off or removed while it was read is left out, as one already
    // off or gone is.
    return outcomes.filter((outcome) => outcome !== null).filter((outcome) => outcome.source.enabled);
  }

  /**
   * Whether the registry a plugin artifact or a plugin came from is switched
   * off or removed, or null when it is in use, or when there was none. What was
   * already received from it can still be installed, so the answers on the way
   * there warn instead (#1101).
   */
  async outOfUse(registrySlug: string | null): Promise<RegistryOutOfUse | null> {
    if (registrySlug === null) {
      return null;
    }

    const source = await this.db.pluginRegistrySource.findUnique({
      where: { slug: registrySlug },
      select: { enabled: true },
    });

    if (source === null) {
      return { registrySlug, state: 'removed' };
    }

    return source.enabled ? null : { registrySlug, state: 'switched_off' };
  }

  /**
   * `outOfUse` for the answer to a write that has committed: an install, a
   * staging or an update approval of `pluginSlug`. The write stands whatever
   * this read does, so a read that fails is logged and answers undefined rather
   * than failing the write's answer. Undefined and not null, which would say
   * the registry is in use (#1101).
   */
  async outOfUseAfterCommit(
    pluginSlug: string,
    registrySlug: string | null,
  ): Promise<RegistryOutOfUse | null | undefined> {
    try {
      return await this.outOfUse(registrySlug);
    } catch (err) {
      logFailure(
        this.logger,
        `Plugin '${pluginSlug}': its registry '${registrySlug}' could not be read after the write committed, so the ` +
          'response carries no registry warning',
        err,
      );

      return undefined;
    }
  }

  /**
   * The release of `slug` at `version`, when the registry lists it on a
   * release channel enabled for the source, or among the installed plugin's
   * extra ones. Not the newest: staging accepts any
   * version but the active one (#1096), so an older release on an enabled
   * channel is installable too. One version can be on two channels with
   * different files, so the caller may name the channel; otherwise stable wins
   * (#1101). A plugin's extra release channels count for it in the registry it
   * follows, and nowhere else (#1099).
   *
   * Nothing is resolved from a source that is switched off, before the index is
   * read or while it is. A plugin artifact already received from it can still be
   * installed or staged.
   */
  async resolveRelease(
    registrySlug: string,
    slug: string,
    version: string,
    channel?: PluginReleaseChannelValue,
  ): Promise<ResolvedRegistryRelease> {
    const source = await this.findSource(registrySlug);

    if (!source.enabled) {
      throw new PluginRegistrySourceDisabledError(registrySlug);
    }

    // Judged again on the row the read handed back: a slow registry leaves a
    // server admin time to switch the source off or change its channels (#1101).
    const { index, source: fetched } = await this.client.fetchIndex(source);

    if (!fetched.enabled) {
      throw new PluginRegistrySourceDisabledError(registrySlug);
    }

    const entry = index.entries.find((candidate) => candidate.slug === slug);
    if (entry === undefined) {
      throw new PluginRegistryEntryNotFoundError(registrySlug, slug);
    }

    // Read after the index, as the source's channels are, and only for a slug
    // the index lists, so no other text reaches the query.
    const plugin = await this.db.plugin.findUnique({
      where: { slug },
      select: { registrySlug: true, uninstalledAt: true, extraReleaseChannels: true },
    });
    const followed = plugin !== null && plugin.uninstalledAt === null && plugin.registrySlug === registrySlug;
    const enabled = new Set(
      channelsFor(fetched, await this.serverChannels(), followed ? plugin.extraReleaseChannels : []),
    );

    const listed = listedReleases(entry, enabled).find(
      (candidate) =>
        candidate.enabled &&
        candidate.release.version === version &&
        (channel === undefined || candidate.channel === channel),
    );
    if (listed !== undefined) {
      return { registrySlug, slug, channel: listed.channel, release: listed.release };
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
    // A slug no source can have is not asked about (#1101): it may come from
    // the body of a post, or from a caller outside HTTP, and Postgres refuses a
    // NUL byte in text. A path's `%00` is refused before routing (#1504).
    const source = PLUGIN_SLUG_PATTERN.test(registrySlug)
      ? await this.db.pluginRegistrySource.findUnique({ where: { slug: registrySlug } })
      : null;

    if (source === null) {
      throw new PluginRegistrySourceNotFoundError(registrySlug);
    }

    return source;
  }

  /** The extra release channels of the installed plugins that follow one of these registries (#1099). */
  private async extraChannels(registrySlugs: string[]): Promise<ExtraChannels> {
    const plugins = await this.db.plugin.findMany({
      where: { registrySlug: { in: registrySlugs }, uninstalledAt: null, extraReleaseChannels: { isEmpty: false } },
      select: { slug: true, registrySlug: true, extraReleaseChannels: true },
    });
    const byRegistry = new Map<string, Map<string, PluginReleaseChannel[]>>();

    for (const { slug, registrySlug, extraReleaseChannels } of plugins) {
      if (registrySlug === null) {
        continue;
      }

      const ofRegistry = byRegistry.get(registrySlug) ?? new Map<string, PluginReleaseChannel[]>();
      byRegistry.set(registrySlug, ofRegistry.set(slug, extraReleaseChannels));
    }

    return byRegistry;
  }

  /** The release channels the server accepts, as manifest values in `PLUGIN_RELEASE_CHANNELS` order. */
  private async serverChannels(): Promise<PluginReleaseChannelValue[]> {
    const { pluginReleaseChannels } = await this.db.systemSetting.findUniqueOrThrow({
      where: { singleton: true },
      select: { pluginReleaseChannels: true },
    });

    return toManifestChannels(pluginReleaseChannels);
  }
}
