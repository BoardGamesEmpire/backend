import type { HouseholdPlugin, Plugin, Prisma, UserPlugin } from '@bge/database';
import { PluginCategory, PluginExecutionMode, PluginReleaseChannel, PluginScope } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION, PluginSecretStatusDto } from './plugin-secret-status.response';

/**
 * OpenAPI models for the answers to the writes that return the row they
 * changed: the plugin's row (the server settings PATCH, enable, disable and
 * the update rejection), a household's unit enablement (its settings PATCH
 * and its switch-off) or a user's (its switch-off), and the uninstall's row
 * with the units it switched off. Each lists the declared plugin secrets' status beside
 * the settings document, never a value (#581).
 */

/**
 * The plugin's row as a write left it: the server settings PATCH, enable,
 * disable, or the update approval or rejection. Every column, as stored, and
 * the status of each server secret beside its settings document (#581).
 *
 * The update check's columns are what the last check stored, newer than the
 * plugin's version or not. Show the inventory's `updateCheck` instead, which
 * offers a release only while it is newer and could be installed. Only a server
 * admin is answered with this row, so an author's link is whole here (#1099).
 */
export class PluginRowDto implements Plugin {
  @ApiProperty()
  id!: string;

  @ApiProperty({ description: 'Manifest slug, the install identity every plugin route addresses' })
  slug!: string;

  @ApiProperty({ description: 'The active version' })
  version!: string;

  @ApiProperty({ enum: PluginCategory, enumName: 'PluginCategory' })
  category!: PluginCategory;

  @ApiProperty({ enum: PluginScope, enumName: 'PluginScope' })
  scope!: PluginScope;

  @ApiProperty({
    enum: PluginExecutionMode,
    enumName: 'PluginExecutionMode',
    nullable: true,
    description: 'The execution mode a server admin set for this plugin; null when none was set',
  })
  executionModeOverride!: PluginExecutionMode | null;

  @ApiProperty({ description: "The plugin's Server switch; each unit's own switch sits beneath it" })
  enabled!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The link the active plugin artifact was fetched from; null for an upload',
  })
  installedFromUrl!: string | null;

  @ApiProperty({ description: 'SHA-256 of the active plugin artifact' })
  installedSha256!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The registry source the active plugin artifact was discovered through',
  })
  registrySlug!: string | null;

  @ApiProperty({ type: 'object', additionalProperties: true, description: 'The active plugin manifest, as validated' })
  manifestJson!: Prisma.JsonValue;

  @ApiProperty({ type: 'object', additionalProperties: true, description: "The server's settings document" })
  config!: Prisma.JsonValue;

  @ApiPropertyOptional({ type: [PluginSecretStatusDto], description: PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION })
  secrets?: PluginSecretStatusDto[];

  @ApiProperty({ description: 'True when the plugin failed to load at the last start' })
  loadFailed!: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'Why the plugin failed to load' })
  loadError!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The server admin who installed the plugin' })
  installedById!: string | null;

  @ApiProperty({ type: Date })
  installedAt!: Date;

  @ApiProperty({ description: 'Whether the server looks for newer releases of the plugin' })
  updateCheckEnabled!: boolean;

  @ApiProperty({ type: Date, nullable: true })
  lastUpdateCheckAt!: Date | null;

  @ApiProperty({ type: String, nullable: true, description: 'The newest release the update check found' })
  latestKnownVersion!: string | null;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    nullable: true,
    description: 'The release channel of that release',
  })
  latestKnownChannel!: PluginReleaseChannel | null;

  @ApiProperty({ type: String, nullable: true, description: 'Security advisory text for that release' })
  securityAdvisory!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Link to that release’s plugin artifact' })
  latestKnownUrl!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'SHA-256 of that release’s plugin artifact' })
  latestKnownSha256!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The registry source that lists that release; null when the plugin’s author gave it',
  })
  latestKnownRegistrySlug!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Release notes for that release' })
  latestKnownReleaseNotes!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The BGE versions that release runs on; null when it names none',
  })
  latestKnownBgeCompat!: string | null;

  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description:
      'Every release the update check found that says it fixes a security problem, once from each source that gives it',
  })
  knownAdvisories!: Prisma.JsonValue;

  @ApiProperty({
    type: [String],
    description: 'Stable codes for what kept the last check from asking a source; empty when every source answered',
  })
  updateCheckProblems!: string[];

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: 'Release channels this plugin accepts on top of the set that applies to it; empty adds none',
  })
  extraReleaseChannels!: PluginReleaseChannel[];

  @ApiProperty({ type: String, nullable: true, description: 'The staged update’s version; null when none is staged' })
  pendingVersion!: string | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'The staged update’s plugin manifest; null when none is staged',
  })
  pendingManifestJson!: Prisma.JsonValue | null;

  @ApiProperty({ type: String, nullable: true, description: 'SHA-256 of the staged update’s plugin artifact' })
  pendingSha256!: string | null;

  @ApiProperty({ type: Date, nullable: true, description: 'When the update was staged' })
  pendingSince!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The staging an update approval or a rejection must name',
  })
  pendingStagingId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The link the staged update’s plugin artifact was fetched from; null for an upload',
  })
  pendingFromUrl!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The registry source the staged update’s plugin artifact was discovered through',
  })
  pendingRegistrySlug!: string | null;

  @ApiProperty({
    description:
      'True when the server has recorded a change, such as a new active version or a plugin switched on while ' +
      'not loaded, that it will act on only after its next restart',
  })
  restartRequired!: boolean;

  @ApiProperty({ type: Date, nullable: true, description: 'When the plugin was uninstalled; null while installed' })
  uninstalledAt!: Date | null;

  @ApiProperty({ type: Date })
  createdAt!: Date;

  @ApiProperty({ type: Date })
  updatedAt!: Date;
}

/** The answer to a server write that returns the plugin's row. */
export class PluginRowResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: PluginRowDto, description: "The plugin's row as the write left it, its server secrets listed" })
  plugin!: PluginRowDto;
}

/** A household's unit enablement as a write left it, its household secrets listed. */
export class HouseholdUnitEnablementDto implements HouseholdPlugin {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  householdId!: string;

  @ApiProperty()
  pluginId!: string;

  @ApiProperty({ description: "The household's own switch: true when the plugin is switched on here" })
  enabled!: boolean;

  @ApiProperty({ type: 'object', additionalProperties: true, description: "The household's settings document" })
  config!: HouseholdPlugin['config'];

  @ApiPropertyOptional({ type: [PluginSecretStatusDto], description: PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION })
  secrets?: PluginSecretStatusDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

/** The answer to a household write that returns its unit enablement. */
export class HouseholdUnitEnablementResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: HouseholdUnitEnablementDto })
  unit!: HouseholdUnitEnablementDto;
}

/** A user's unit enablement as a switch-off or a settings write left it, its user secrets listed (#228). */
export class UserUnitEnablementDto implements UserPlugin {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  userId!: string;

  @ApiProperty()
  pluginId!: string;

  @ApiProperty({ description: "The user's own switch: true when the plugin is switched on for them" })
  enabled!: boolean;

  @ApiProperty({ type: 'object', additionalProperties: true, description: "The user's settings document" })
  config!: UserPlugin['config'];

  @ApiPropertyOptional({ type: [PluginSecretStatusDto], description: PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION })
  secrets?: PluginSecretStatusDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

/** The answer to a user's switch-off of their own unit, or to a write of their own settings (#228). */
export class UserUnitEnablementResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: UserUnitEnablementDto })
  unit!: UserUnitEnablementDto;
}

/** A consent unit the uninstall switched off. */
export class AffectedUnitDto {
  @ApiPropertyOptional({ type: String, description: 'Set for a household unit' })
  householdId?: string;

  @ApiProperty({ enum: ['Household', 'User'] })
  scopeType!: 'Household' | 'User';

  @ApiPropertyOptional({ type: String, description: 'Set for a user unit' })
  userId?: string;
}

/** The answer to an uninstall: the plugin's row, its server secrets listed as not set, and the units switched off. */
export class PluginUninstallResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: PluginRowDto, description: "The plugin's row as the uninstall left it" })
  plugin!: PluginRowDto;

  @ApiProperty({
    type: [AffectedUnitDto],
    description: 'Each household and user unit that had the plugin switched on, now switched off',
  })
  affectedUnits!: AffectedUnitDto[];
}
