import type { PluginRegistrySource } from '@bge/database';
import { PluginReleaseChannel } from '@bge/database';
import { MANIFEST_RELEASE_CHANNEL_TO_PRISMA } from '@bge/plugin';
import type { RegistryBrowse, RegistryBrowseEntry } from '@bge/plugin-artifacts';
import type { LocalizedString } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_CATEGORIES } from '@boardgamesempire/plugin-manifest';
import { ApiProperty } from '@nestjs/swagger';

/**
 * OpenAPI models for browsing a plugin registry (#1097). Release channels go
 * out in the form every Prisma enum on this API does (`Stable`, `Beta`,
 * `Dev`), mapped from the manifest's lowercase words at this edge, so a client
 * reads the same value from the settings, from a plugin's latest known
 * channel and from here.
 */

export class PluginRegistrySourceResponseDto implements Pick<
  PluginRegistrySource,
  'lastFetchError' | 'lastFetchedAt' | 'name' | 'official' | 'registrySchemaVersion' | 'slug'
> {
  @ApiProperty({ description: 'The name of the registry on this server; the path to browse it by' })
  slug!: string;

  @ApiProperty({ description: 'Display name' })
  name!: string;

  @ApiProperty({ description: 'True for the registry the project runs, which every server has and cannot remove' })
  official!: boolean;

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
    description: 'The release channel the release is on, one the server has switched on',
  })
  channel!: PluginReleaseChannel;

  @ApiProperty({ description: 'The SHA-256 the registry lists for the release, lowercase' })
  sha256!: string;
}

export class PluginRegistryEntryResponseDto {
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
    type: PluginRegistryReleaseDto,
    nullable: true,
    description:
      'The newest release on a release channel the server has switched on. Null when the entry has none, in ' +
      '`channels` the release channels it does have releases on, so a server admin can see which to switch on',
  })
  release!: PluginRegistryReleaseDto | null;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: 'The release channels the entry has releases on, whether or not the server has them on',
  })
  channels!: PluginReleaseChannel[];
}

export class PluginRegistryBrowseResponseDto {
  @ApiProperty({ type: PluginRegistrySourceResponseDto })
  source!: PluginRegistrySourceResponseDto;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: 'The release channels this server has switched on',
  })
  enabledChannels!: PluginReleaseChannel[];

  @ApiProperty({ type: [PluginRegistryEntryResponseDto] })
  entries!: PluginRegistryEntryResponseDto[];
}

/** A registry source's own fields, as a server admin reads them. */
export const presentRegistrySource = ({
  lastFetchError,
  lastFetchedAt,
  name,
  official,
  registrySchemaVersion,
  slug,
}: PluginRegistrySource): PluginRegistrySourceResponseDto => ({
  slug,
  name,
  official,
  registrySchemaVersion,
  lastFetchedAt,
  lastFetchError,
});

const presentEntry = (
  { badge, channels, entry, offered }: RegistryBrowseEntry,
  text: (value: LocalizedString) => string,
): PluginRegistryEntryResponseDto => ({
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
  release:
    offered === null
      ? null
      : {
          version: offered.release.version,
          channel: MANIFEST_RELEASE_CHANNEL_TO_PRISMA[offered.channel],
          sha256: offered.release.sha256,
        },
  channels: channels.map((channel) => MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]),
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
  entries: browse.entries.map((entry) => presentEntry(entry, text)),
});
