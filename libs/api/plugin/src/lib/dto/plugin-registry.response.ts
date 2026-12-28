import type { PluginRegistrySource } from '@bge/database';
import { PluginReleaseChannel } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { toErrorCode } from '@bge/i18n';
import { MANIFEST_RELEASE_CHANNEL_TO_PRISMA } from '@bge/plugin';
import type {
  PluginRegistryReadError,
  RegistryBrowse,
  RegistryBrowseEntry,
  RegistryBrowseOutcome,
} from '@bge/plugin-artifacts';
import { recordedLink } from '@bge/plugin-artifacts';
import type { LocalizedString } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_CATEGORIES } from '@boardgamesempire/plugin-manifest';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { describeRegistryReadError } from '../filters/registry-read-error.rendering';

/**
 * OpenAPI models for browsing a plugin registry (#1097). Release channels go
 * out in the form every Prisma enum on this API does (`Stable`, `Beta`,
 * `Dev`), mapped from the manifest's lowercase words at this edge, so a client
 * reads the same value from the settings, from a plugin's latest known
 * channel and from here.
 */

export class PluginRegistrySourceResponseDto implements Pick<
  PluginRegistrySource,
  'enabled' | 'indexUrl' | 'lastFetchError' | 'lastFetchedAt' | 'name' | 'official' | 'registrySchemaVersion' | 'slug'
> {
  @ApiProperty({ description: 'The name of the registry on this server; the path to browse it by' })
  slug!: string;

  @ApiProperty({ description: 'Display name' })
  name!: string;

  @ApiProperty({ description: 'True for the registry the project runs, which every server has and cannot remove' })
  official!: boolean;

  @ApiProperty({
    description:
      'False when a server admin has switched the registry off: it is left out of the read of every registry, ' +
      'and no new plugin artifact is taken from it. One already received can still be installed, with a warning, and plugins ' +
      'already installed from it are untouched',
  })
  enabled!: boolean;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    nullable: true,
    description:
      "The release channels enabled for this registry, in place of the server's; null when it follows the server's",
  })
  releaseChannels!: PluginReleaseChannel[] | null;

  @ApiProperty({ description: "Where the registry's index is, without its query or fragment" })
  indexUrl!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'The registry schema version its index last announced; null until the server has read one',
  })
  registrySchemaVersion!: number | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: "When the server last read the registry's index successfully; null if it never has",
  })
  lastFetchedAt!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "The code of the last attempt's failure; null when the last attempt succeeded",
  })
  lastFetchError!: string | null;
}

export class PluginRegistrySourceListResponseDto {
  @ApiProperty({
    type: [PluginRegistrySourceResponseDto],
    description: 'Every registry source, the official one first',
  })
  sources!: PluginRegistrySourceResponseDto[];
}

export class PluginRegistryAuthorDto {
  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  githubHandle!: string | null;
}

export class PluginRegistryReleaseDto {
  @ApiProperty({ description: "The release's version, canonical semver" })
  version!: string;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    description: 'The release channel the release is on',
  })
  channel!: PluginReleaseChannel;

  @ApiProperty({ description: 'The SHA-256 the registry lists for the release, lowercase' })
  sha256!: string;

  @ApiProperty({
    description:
      "Whether the channel is enabled for this registry, or is one of the installed plugin's extra release " +
      'channels (#1099). Only a release that is enabled installs',
  })
  enabled!: boolean;

  @ApiProperty({
    description:
      'True for the newest release among the enabled ones; false on every release when none is enabled. Of ' +
      'two channels with the same version, the more settled one is marked',
  })
  newest!: boolean;
}

export class PluginRegistryEntryResponseDto {
  @ApiProperty({ description: 'The registry that lists the entry' })
  registrySlug!: string;

  @ApiProperty({ description: "The plugin's slug" })
  slug!: string;

  @ApiProperty({ description: 'Localized for the request' })
  displayName!: string;

  @ApiProperty({ description: 'Localized for the request' })
  description!: string;

  @ApiProperty({ type: PluginRegistryAuthorDto })
  author!: PluginRegistryAuthorDto;

  @ApiProperty({ enum: PLUGIN_CATEGORIES })
  category!: string;

  @ApiProperty({
    description: 'Whether to show the official badge: the entry says it is official and its registry is official too',
  })
  official!: boolean;

  @ApiProperty({ description: 'The registry marks the plugin deprecated. It can still be installed' })
  deprecated!: boolean;

  @ApiProperty({ type: String, nullable: true })
  sourceUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  homepageUrl!: string | null;

  @ApiProperty({ type: String, nullable: true, description: "An SPDX license identifier, in the registry's words" })
  licenseSpdx!: string | null;

  @ApiProperty({
    type: [PluginRegistryReleaseDto],
    description:
      "The entry's releases, one for each release channel it has one on, Stable first. One registry's read " +
      'includes those on channels that are not enabled, so a server admin can see which to switch on',
  })
  releases!: PluginRegistryReleaseDto[];
}

export class PluginRegistryBrowseResponseDto {
  @ApiProperty({ type: PluginRegistrySourceResponseDto })
  source!: PluginRegistrySourceResponseDto;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: "The release channels enabled for this registry: its own set, or the server's",
  })
  enabledChannels!: PluginReleaseChannel[];

  @ApiProperty({ type: [PluginRegistryEntryResponseDto] })
  entries!: PluginRegistryEntryResponseDto[];
}

export class PluginRegistryReadErrorDto {
  @ApiProperty({
    description:
      'PLUGIN_REGISTRY_UNREACHABLE, PLUGIN_REGISTRY_INDEX_MALFORMED, PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED or ' +
      'PLUGIN_REGISTRY_IDENTITY_MISMATCH',
  })
  code!: string;

  @ApiProperty({ type: String, description: 'What happened, localized for the request' })
  message!: I18nMessage;

  @ApiPropertyOptional({ description: 'For PLUGIN_REGISTRY_UNREACHABLE: why it could not be reached' })
  reason?: string;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'For PLUGIN_REGISTRY_UNREACHABLE: the status the registry answered with, if it answered',
  })
  upstreamStatus?: number | null;

  @ApiPropertyOptional({ description: 'For PLUGIN_REGISTRY_IDENTITY_MISMATCH: the slug the index names' })
  indexSlug?: string;

  @ApiPropertyOptional({
    description: 'For PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED: the registry schema version the index announced',
  })
  registrySchemaVersion?: number;
}

export class PluginRegistryReadOutcomeDto {
  @ApiProperty({ type: PluginRegistrySourceResponseDto })
  source!: PluginRegistrySourceResponseDto;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: "The release channels enabled for this registry: its own set, or the server's",
  })
  enabledChannels!: PluginReleaseChannel[];

  @ApiProperty({
    type: PluginRegistryReadErrorDto,
    nullable: true,
    description: 'Why the registry could not be read, in which case it has no entries; null when it was read',
  })
  error!: PluginRegistryReadErrorDto | null;
}

export class PluginRegistryAllEntriesResponseDto {
  @ApiProperty({
    type: [PluginRegistryReadOutcomeDto],
    description: 'Every switched-on registry, the official one first, each read or with why it was not',
  })
  registries!: PluginRegistryReadOutcomeDto[];

  @ApiProperty({
    type: [PluginRegistryEntryResponseDto],
    description:
      'The entries of every registry that was read, each naming its registry, with the releases on the channels ' +
      'enabled for it. Two registries listing one slug give two entries; an entry with no such release is left out',
  })
  entries!: PluginRegistryEntryResponseDto[];
}

/** A registry source's own fields, as a server admin reads them. */
export const presentRegistrySource = ({
  enabled,
  indexUrl,
  lastFetchError,
  lastFetchedAt,
  name,
  official,
  registrySchemaVersion,
  releaseChannels,
  slug,
}: PluginRegistrySource): PluginRegistrySourceResponseDto => ({
  slug,
  name,
  official,
  enabled,
  // Unset is stored as an empty list (#1101).
  releaseChannels: releaseChannels.length === 0 ? null : releaseChannels,
  // A token may sit in the query, as in a plugin artifact's link.
  indexUrl: recordedLink(indexUrl),
  registrySchemaVersion,
  lastFetchedAt,
  lastFetchError,
});

const presentEntry = (
  registrySlug: string,
  { badge, entry, newest, releases }: RegistryBrowseEntry,
  text: (value: LocalizedString) => string,
): PluginRegistryEntryResponseDto => ({
  registrySlug,
  slug: entry.slug,
  displayName: text(entry.displayName),
  description: text(entry.description),
  author: { name: entry.author.name, githubHandle: entry.author.githubHandle ?? null },
  category: entry.category,
  official: badge,
  deprecated: entry.deprecated,
  sourceUrl: entry.sourceUrl ?? null,
  homepageUrl: entry.homepageUrl ?? null,
  licenseSpdx: entry.licenseSpdx ?? null,
  releases: releases.map(({ channel, enabled, release }) => ({
    version: release.version,
    channel: MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel],
    sha256: release.sha256,
    enabled,
    newest: channel === newest,
  })),
});

/**
 * A browse as the API serves it. `text` resolves a localized string for the
 * request, and it never throws: a registry entry whose text has no usable
 * language tag was skipped when the index was read.
 */
export const presentRegistryBrowse = (
  browse: RegistryBrowse,
  text: (value: LocalizedString) => string,
): PluginRegistryBrowseResponseDto => ({
  source: presentRegistrySource(browse.source),
  enabledChannels: browse.enabledChannels.map((channel) => MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]),
  entries: browse.entries.map((entry) => presentEntry(browse.source.slug, entry, text)),
});

const presentReadError = (error: PluginRegistryReadError): PluginRegistryReadErrorDto => {
  const { fields, message } = describeRegistryReadError(error);

  return { code: toErrorCode(error.name), message, ...fields };
};

/**
 * Every registry's read together (#1101). A registry that was not read is
 * listed with why; its message is translated by the app's response interceptor.
 */
export const presentRegistryBrowseOutcomes = (
  outcomes: RegistryBrowseOutcome[],
  text: (value: LocalizedString) => string,
): PluginRegistryAllEntriesResponseDto => ({
  registries: outcomes.map((outcome) => ({
    source: presentRegistrySource(outcome.source),
    enabledChannels: outcome.enabledChannels.map((channel) => MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]),
    error: outcome.kind === 'failed' ? presentReadError(outcome.error) : null,
  })),
  entries: outcomes.flatMap((outcome) =>
    outcome.kind === 'read' ? outcome.entries.map((entry) => presentEntry(outcome.source.slug, entry, text)) : [],
  ),
});

export class PluginFromRemovedRegistryDto {
  @ApiProperty({ description: "The plugin's slug" })
  slug!: string;

  @ApiProperty({ description: 'The installed version' })
  version!: string;
}

export class RemovePluginRegistrySourceResponseDto {
  @ApiProperty({
    type: [PluginFromRemovedRegistryDto],
    description: 'The installed plugins that came from the removed registry. They stay installed',
  })
  plugins!: PluginFromRemovedRegistryDto[];
}
