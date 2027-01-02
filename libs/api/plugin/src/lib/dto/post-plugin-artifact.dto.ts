import { PluginReleaseChannel } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/**
 * The receiver keeps client values in the errors it raises (a value that is not
 * a checksum comes back as `expectedSha256`), so every client string is capped
 * at the edge (#1094). The receiver trims and lowercases the checksum before it
 * compares, so the cap counts what the client sent.
 */
export const PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH = 128;
export const PLUGIN_ARTIFACT_URL_MAX_LENGTH = 2048;

/**
 * The registry lookup quotes the registry and the plugin back in its refusals,
 * so each is capped at the edge too (#1097). Past any plugin slug, which is at
 * most 104 characters (#1102).
 */
export const PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH = 128;

/**
 * Semver accepts canonical versions up to 256 characters, and the registry
 * parser accepts any canonical version (#1097). Kept separate from the slug
 * cap so an offered release can always be submitted back.
 */
export const PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH = 256;

/**
 * A registry entry to install or stage from (#1097): which registry, which
 * plugin, which version. Shape-only: whether the registry lists that release on
 * an enabled release channel, or one of the installed plugin's extra ones, is
 * the server's lookup.
 */
export class PostPluginArtifactRegistryEntryDto {
  @ApiProperty({
    description: 'The plugin registry, by its slug on this server, such as `bge-official`.',
    maxLength: PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  registrySlug!: string;

  @ApiProperty({
    description: "The registry entry's plugin slug.",
    maxLength: PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_REGISTRY_ENTRY_INPUT_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  slug!: string;

  @ApiProperty({
    description:
      'The release to fetch. It must be one the registry lists on a release channel enabled for the registry, ' +
      "or on one of the installed plugin's extra release channels; it need not be the newest.",
    maxLength: PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_REGISTRY_ENTRY_VERSION_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  version!: string;

  @ApiPropertyOptional({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    description:
      'The release channel to take the version from. It must be enabled for the registry, or be one of the ' +
      "installed plugin's extra release channels. One version can be on two channels with different files; " +
      'without a channel the server takes the most settled one, Stable first.',
  })
  @IsEnum(PluginReleaseChannel, { message: i18nValidationMessage('validation.isEnum') })
  // Not IsOptional, which would let a null through as a channel.
  @ValidateIf((_, value: unknown) => value !== undefined)
  channel?: PluginReleaseChannel;
}

/** Whether the body names a registry entry; a null one names none, as an empty `url` names no link. */
export const hasRegistryEntry = <T extends Pick<PostPluginArtifactDto, 'registry'>>(
  dto: T,
): dto is T & { registry: PostPluginArtifactRegistryEntryDto } => dto.registry !== undefined && dto.registry !== null;

/**
 * The JSON half of `POST /plugins/artifacts`; the upload is the multipart half,
 * whose `file` part multer takes before this is validated. Shape-only: whether
 * exactly one of link, file and registry entry arrived is the handler's call,
 * and whether the checksum is one is the receiver's.
 */
export class PostPluginArtifactDto {
  @ApiPropertyOptional({
    description:
      'The SHA-256 checksum the plugin artifact must have, 64 hexadecimal characters in either case. The server ' +
      'refuses the plugin artifact, and keeps nothing of it, if its bytes have another checksum. Required with a ' +
      "link or a file. With a registry entry it is optional: the server takes the entry's checksum, and refuses " +
      'one sent here that differs from it before downloading anything.',
    maxLength: PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  // Required unless a registry entry is sent; beside an entry, validated and
  // capped whenever it is sent, since the receiver quotes it back (#1097).
  @ValidateIf((dto: PostPluginArtifactDto) => !hasRegistryEntry(dto) || dto.sha256 !== undefined)
  sha256?: string;

  @ApiPropertyOptional({
    description:
      'An http or https address to download the plugin artifact from, with no username or password in it. Send ' +
      'exactly one of it, a `file` or a `registry` entry. The server downloads from the whole link but records it ' +
      'without its query or fragment, where a presigned link keeps its token.',
    maxLength: PLUGIN_ARTIFACT_URL_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_ARTIFACT_URL_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsOptional()
  url?: string;

  @ApiPropertyOptional({
    description:
      "A plugin registry's entry to fetch a release of (#1097). The server reads the registry's index, finds the " +
      "release on a release channel enabled for the registry, or on one of the installed plugin's extra release " +
      "channels, and downloads it with the entry's checksum as the expected one. Send exactly one of it, a `url` " +
      'or a `file`.',
    type: () => PostPluginArtifactRegistryEntryDto,
  })
  // @ValidateNested checks an array's elements and passes the array itself;
  // IsObject refuses an array, so none reaches the receiver as an entry (#1097).
  @ValidateNested()
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  @Type(() => PostPluginArtifactRegistryEntryDto)
  @IsOptional()
  registry?: PostPluginArtifactRegistryEntryDto;
}
