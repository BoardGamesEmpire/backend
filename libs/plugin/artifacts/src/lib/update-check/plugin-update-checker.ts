import type { Plugin, PluginRegistrySource } from '@bge/database';
import { DatabaseService } from '@bge/database';
import type { KnownAdvisory, PluginModuleOptions, PluginUpdateCheckReading, UpdateCheckProblemCode } from '@bge/plugin';
import {
  channelsFor,
  distinctAdvisories,
  knownAdvisoriesOf,
  MANIFEST_RELEASE_CHANNEL_TO_PRISMA,
  MODULE_OPTIONS_TOKEN,
  PluginUpdateCheckCompletedEvent,
  PRISMA_RELEASE_CHANNEL_TO_MANIFEST,
  readOfferSettings,
  readServerChannels,
  updateCheckReadingOf,
} from '@bge/plugin';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { ChannelReleases, PluginManifest, PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_RELEASE_CHANNELS } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginRegistryClient, PluginRegistryReadOutcome } from '../registry/plugin-registry.client';
import type { PluginRegistryReadError } from '../registry/registry.errors';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistryUnreachableError,
} from '../registry/registry.errors';
import { PluginAdvisoryNotifier } from './plugin-advisory-notifier';
import { PluginAuthorClient } from './plugin-author.client';
import type { UpdateCandidate } from './select-update';
import { selectUpdate } from './select-update';
import { storedManifestOf } from './stored-manifest-of';
import { unreadableChannels } from './unreadable-channels';

/**
 * The registry indexes one run has read: each source once, however many of the
 * run's plugins follow it (#1099). The source's row in an outcome is as that
 * read left it, so a later plugin's check reads the row again for its settings.
 */
export class RegistryReads {
  private readonly reads = new Map<string, Promise<PluginRegistryReadOutcome>>();

  constructor(private readonly client: PluginRegistryClient) {}

  read(source: PluginRegistrySource): Promise<PluginRegistryReadOutcome> {
    const read = this.reads.get(source.id) ?? this.client.readSource(source);
    this.reads.set(source.id, read);

    return read;
  }
}

/** What asking one source came to. */
interface SourceAnswer {
  /** Why it couldn't be asked or its answer read at all, or `null`. */
  readonly problem: UpdateCheckProblemCode | null;

  readonly releases: ChannelReleases;

  /**
   * Whether it couldn't be read, so the release it gave before stays a
   * candidate: one failed request doesn't make a known security fix disappear.
   * A registry that is switched off or removed is not: a server admin meant it.
   */
  readonly unread: boolean;

  /**
   * The release channels whose release it has and the server couldn't read.
   * The release it gave before on one of them stays a candidate too.
   */
  readonly unreadable: readonly PluginReleaseChannelValue[];
}

interface RegistryAnswer extends SourceAnswer {
  /** The source's row, whose own release channels apply; `null` when there is none. */
  readonly source: PluginRegistrySource | null;
}

const NOTHING: SourceAnswer = { problem: null, releases: {}, unread: false, unreadable: [] };

const readErrorProblem = (err: PluginRegistryReadError): UpdateCheckProblemCode => {
  if (err instanceof PluginRegistryUnreachableError) {
    return 'PLUGIN_REGISTRY_UNREACHABLE';
  }

  if (err instanceof PluginRegistryIndexMalformedError) {
    return 'PLUGIN_REGISTRY_INDEX_MALFORMED';
  }

  if (err instanceof PluginRegistryIdentityMismatchError) {
    return 'PLUGIN_REGISTRY_IDENTITY_MISMATCH';
  }

  return 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED';
};

/** A source's releases, the more settled channel first, so it wins a tie of one version. */
const candidatesOf = (releases: ChannelReleases, registrySlug: string | null): UpdateCandidate[] =>
  PLUGIN_RELEASE_CHANNELS.flatMap((channel) => {
    const release = releases[channel];

    return release === undefined ? [] : [{ channel, registrySlug, release }];
  });

/** The release the last check stored, as a candidate again. */
const storedCandidate = (plugin: Plugin): UpdateCandidate | null => {
  const { latestKnownVersion, latestKnownChannel, latestKnownUrl, latestKnownSha256 } = plugin;
  if (
    latestKnownVersion === null ||
    latestKnownChannel === null ||
    latestKnownUrl === null ||
    latestKnownSha256 === null
  ) {
    return null;
  }

  return {
    channel: PRISMA_RELEASE_CHANNEL_TO_MANIFEST[latestKnownChannel],
    registrySlug: plugin.latestKnownRegistrySlug,
    release: {
      version: latestKnownVersion,
      tarballUrl: latestKnownUrl,
      sha256: latestKnownSha256,
      bgeCompat: plugin.latestKnownBgeCompat ?? undefined,
      releaseNotes: plugin.latestKnownReleaseNotes ?? undefined,
      securityAdvisory: plugin.securityAdvisory ?? undefined,
    },
  };
};

/** Whether a source couldn't be read, or not on this release channel, so that what it gave before stands in. */
const missedOn = (answer: SourceAnswer, channel: PluginReleaseChannelValue): boolean =>
  answer.unread || answer.unreadable.includes(channel);

/**
 * The releases to choose from, the registry's before the author's, so the
 * registry wins a tie. A source that couldn't be read, or whose release on the
 * stored release's channel couldn't, is stood in for, in its place, by that
 * stored release.
 */
const candidatesFrom = (plugin: Plugin, registry: SourceAnswer, author: SourceAnswer): UpdateCandidate[] => {
  const stored = storedCandidate(plugin);
  const keptFrom = (answer: SourceAnswer, registrySlug: string | null): UpdateCandidate[] =>
    stored !== null && stored.registrySlug === registrySlug && missedOn(answer, stored.channel) ? [stored] : [];

  return [
    ...candidatesOf(registry.releases, plugin.registrySlug),
    ...(plugin.registrySlug === null ? [] : keptFrom(registry, plugin.registrySlug)),
    ...candidatesOf(author.releases, null),
    ...keptFrom(author, null),
  ];
};

/** The stored advisories whose source couldn't be read this time, kept as the stored release is. */
const keptAdvisoriesFrom = (plugin: Plugin, registry: SourceAnswer, author: SourceAnswer): KnownAdvisory[] =>
  knownAdvisoriesOf(plugin).filter(
    ({ channel, registrySlug }) =>
      (registrySlug === null || registrySlug === plugin.registrySlug) &&
      missedOn(registrySlug === null ? author : registry, PRISMA_RELEASE_CHANNEL_TO_MANIFEST[channel]),
  );

/** What tells two sets of advisories apart, for the lifecycle event: which release says what. */
const advisoriesKey = (advisories: readonly KnownAdvisory[]): string =>
  JSON.stringify(distinctAdvisories(advisories).map(({ securityAdvisory, version }) => [version, securityAdvisory]));

/** Looks for a release newer than one plugin, and saves what it finds (#1099). */
@Injectable()
export class PluginUpdateChecker {
  private readonly logger = new Logger(PluginUpdateChecker.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly author: PluginAuthorClient,
    private readonly eventEmitter: EventEmitter2,
    private readonly notifier: PluginAdvisoryNotifier,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /** The plugin's stored manifest, or `null` when it can no longer be read. */
  manifestOf(plugin: Plugin): PluginManifest | null {
    return storedManifestOf(plugin, this.options);
  }

  /** What the last check left on the plugin, as a server admin reads it: with an author's link whole. */
  async readingOf(plugin: Plugin): Promise<PluginUpdateCheckReading> {
    const settings = await readOfferSettings(this.db, this.options.bgeVersion);

    return updateCheckReadingOf(plugin, this.manifestOf(plugin), settings, 'whole');
  }

  /**
   * Asks the plugin's sources and saves the answer. `plugin` is the row as
   * read after the caller's claim, whose stamp is its `lastUpdateCheckAt`;
   * `checkedBefore` is that column as it was before the claim. The result is
   * written only while the plugin is still as it was read and the claim is
   * still this check's, so of two overlapping checks only the later saves and
   * announces. `superseded` means nothing was saved.
   */
  async check(plugin: Plugin, checkedBefore: Date | null, reads: RegistryReads): Promise<'saved' | 'superseded'> {
    const manifest = this.manifestOf(plugin);
    const authorUrl = manifest?.updateCheck?.url;
    const [registry, author] = await Promise.all([this.askRegistry(plugin, reads), this.askAuthor(plugin, authorUrl)]);
    const accepted = new Set(
      channelsFor(registry.source, await readServerChannels(this.db), plugin.extraReleaseChannels),
    );
    // A release the plugin wouldn't be offered is nothing to report.
    const missing = ({ unreadable }: SourceAnswer): boolean => unreadable.some((channel) => accepted.has(channel));
    const problems = [
      manifest === null ? ('PLUGIN_UPDATE_CHECK_MANIFEST_UNREADABLE' as const) : null,
      registry.problem ?? (missing(registry) ? ('PLUGIN_REGISTRY_INDEX_MALFORMED' as const) : null),
      author.problem ?? (missing(author) ? ('PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED' as const) : null),
      manifest !== null && plugin.registrySlug === null && authorUrl === undefined
        ? ('PLUGIN_UPDATE_CHECK_NO_SOURCE' as const)
        : null,
    ].filter((problem) => problem !== null);

    // A manifest that can't be read hides the author's address too.
    const authorAnswer = manifest === null ? { ...author, unread: true } : author;
    const { advisories, found, incompatible } = selectUpdate({
      candidates: candidatesFrom(plugin, registry, authorAnswer),
      keptAdvisories: keptAdvisoriesFrom(plugin, registry, authorAnswer),
      accepted,
      current: plugin.version,
      bgeVersion: this.options.bgeVersion,
    });

    for (const { channel, release } of incompatible) {
      this.logger.warn(
        `Plugin '${plugin.slug}': skipped version ${quoteUntrustedText(release.version)} on the ${channel} release ` +
          `channel, whose bgeCompat ${quoteUntrustedText(release.bgeCompat ?? '')} excludes this server`,
      );
    }

    const result = {
      latestKnownVersion: found?.release.version ?? null,
      latestKnownChannel: found === null ? null : MANIFEST_RELEASE_CHANNEL_TO_PRISMA[found.channel],
      latestKnownUrl: found?.release.tarballUrl ?? null,
      latestKnownSha256: found?.release.sha256 ?? null,
      latestKnownRegistrySlug: found?.registrySlug ?? null,
      latestKnownReleaseNotes: found?.release.releaseNotes ?? null,
      latestKnownBgeCompat: found?.release.bgeCompat ?? null,
      securityAdvisory: found?.release.securityAdvisory ?? null,
    };

    const { count } = await this.db.plugin.updateMany({
      where: {
        id: plugin.id,
        uninstalledAt: null,
        installedAt: plugin.installedAt,
        installedSha256: plugin.installedSha256,
        extraReleaseChannels: { equals: plugin.extraReleaseChannels },
        lastUpdateCheckAt: plugin.lastUpdateCheckAt,
      },
      data: {
        ...result,
        knownAdvisories: advisories.map((advisory) => ({ ...advisory })),
        updateCheckProblems: problems,
      },
    });

    if (count === 0) {
      await this.discard(plugin);

      return 'superseded';
    }

    this.announce(plugin, checkedBefore, result, advisories, found !== null);
    // On every check that finds an advisory, not only a new one: the notifier
    // tells nobody twice, so this reaches a server admin an earlier check missed.
    if (advisories.length > 0) {
      await this.notifier.notify(plugin, advisories);
    }

    return 'saved';
  }

  /**
   * Makes a plugin that changed during its check due again, unless another
   * check has claimed it since.
   */
  private async discard(plugin: Plugin): Promise<void> {
    this.logger.debug(
      `Plugin '${plugin.slug}' changed or was checked again during an update check, which is discarded`,
    );

    await this.db.plugin.updateMany({
      where: { id: plugin.id, lastUpdateCheckAt: plugin.lastUpdateCheckAt },
      data: { lastUpdateCheckAt: null },
    });
  }

  /** Raises the lifecycle event, only when the release or an advisory found changes. */
  private announce(
    plugin: Plugin,
    checkedBefore: Date | null,
    result: Pick<Plugin, 'latestKnownChannel' | 'latestKnownVersion' | 'securityAdvisory'>,
    advisories: readonly KnownAdvisory[],
    updateAvailable: boolean,
  ): void {
    const { latestKnownVersion, latestKnownChannel, securityAdvisory } = result;
    if (
      latestKnownVersion === plugin.latestKnownVersion &&
      latestKnownChannel === plugin.latestKnownChannel &&
      securityAdvisory === plugin.securityAdvisory &&
      advisoriesKey(advisories) === advisoriesKey(knownAdvisoriesOf(plugin))
    ) {
      return;
    }

    const { id, slug, lastUpdateCheckAt } = plugin;

    this.eventEmitter.emit(
      PluginUpdateCheckCompletedEvent.eventName,
      new PluginUpdateCheckCompletedEvent(
        {
          id,
          slug,
          lastUpdateCheckAt: checkedBefore,
          latestKnownVersion: plugin.latestKnownVersion,
          latestKnownChannel: plugin.latestKnownChannel,
          securityAdvisory: plugin.securityAdvisory,
          knownAdvisories: plugin.knownAdvisories,
        },
        {
          id,
          slug,
          lastUpdateCheckAt,
          latestKnownVersion,
          latestKnownChannel,
          securityAdvisory,
          knownAdvisories: advisories.map((advisory) => ({ ...advisory })),
        },
        updateAvailable,
        lastUpdateCheckAt ?? new Date(),
      ),
    );
  }

  private async askRegistry(plugin: Plugin, reads: RegistryReads): Promise<RegistryAnswer> {
    if (plugin.registrySlug === null) {
      return { ...NOTHING, source: null };
    }

    const removed: RegistryAnswer = { ...NOTHING, problem: 'PLUGIN_REGISTRY_REMOVED', source: null };
    const stored = await this.db.pluginRegistrySource.findUnique({ where: { slug: plugin.registrySlug } });
    if (stored === null) {
      return removed;
    }

    if (!stored.enabled) {
      return { ...NOTHING, problem: 'PLUGIN_REGISTRY_SWITCHED_OFF', source: stored };
    }

    const outcome = await reads.read(stored);
    if (outcome.kind === 'removed') {
      return removed;
    }

    // A server admin may have removed it, switched it off or changed its
    // release channels while its index was read (#1101), or since an earlier
    // plugin of this run had it read, so its settings are read again here.
    const source = await this.db.pluginRegistrySource.findUnique({ where: { id: stored.id } });
    if (source === null) {
      return removed;
    }

    if (!source.enabled) {
      return { ...NOTHING, problem: 'PLUGIN_REGISTRY_SWITCHED_OFF', source };
    }

    if (outcome.kind === 'failed') {
      return { ...NOTHING, problem: readErrorProblem(outcome.error), unread: true, source };
    }

    const entry = outcome.index.entries.find((candidate) => candidate.slug === plugin.slug);
    const skipped = outcome.skipped.filter((skip) => skip.kind !== 'duplicate' && skip.slug === plugin.slug);

    if (entry === undefined) {
      // Listed, but too broken to read, is not "no longer listed".
      return skipped.some((skip) => skip.kind === 'entry')
        ? { ...NOTHING, problem: 'PLUGIN_REGISTRY_INDEX_MALFORMED', unread: true, source }
        : { ...NOTHING, problem: 'PLUGIN_REGISTRY_ENTRY_NOT_FOUND', source };
    }

    const releases = skipped.filter((skip) => skip.kind === 'release');

    return { ...NOTHING, releases: entry.releases, unreadable: unreadableChannels(releases), source };
  }

  private async askAuthor(plugin: Plugin, url: string | undefined): Promise<SourceAnswer> {
    if (url === undefined) {
      return NOTHING;
    }

    const answer = await this.author.ask(url, plugin.slug);

    return answer.kind === 'failed'
      ? { ...NOTHING, problem: answer.problem, unread: true }
      : { ...NOTHING, releases: answer.releases, unreadable: answer.unreadable };
  }
}
