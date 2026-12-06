import type { HouseholdPlugin, UserPlugin } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION, PluginSecretStatusDto } from './plugin-secret-status.response';
import { PluginRowDto } from './plugin-update.response';

/**
 * OpenAPI models for the answers to the writes that return the row they
 * changed: the plugin's row (the server settings PATCH, enable, disable and
 * the update rejection), a household's unit enablement (its settings PATCH
 * and its switch-off) or a user's (its switch-off), and the uninstall's row
 * with the units it switched off. Each lists the declared plugin secrets' status beside
 * the settings document, never a value (#581).
 */

/** The answer to a server write that returns the plugin's row. */
export class PluginRowResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: PluginRowDto, description: "The plugin's row as the write left it, its server secrets listed" })
  plugin!: PluginRowDto;
}

/** A household's unit enablement as a write left it, its household secrets listed. */
export class HouseholdPluginUnitDto implements HouseholdPlugin {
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
export class HouseholdPluginUnitResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: HouseholdPluginUnitDto })
  unit!: HouseholdPluginUnitDto;
}

/** A user's unit enablement as a switch-off left it, its user secrets listed. */
export class UserPluginUnitDto implements UserPlugin {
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

/** The answer to a user's switch-off of their own unit. */
export class UserPluginUnitResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({ type: UserPluginUnitDto })
  unit!: UserPluginUnitDto;
}

/** A consent unit the uninstall switched off. */
export class UninstalledPluginUnitDto {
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
    type: [UninstalledPluginUnitDto],
    description: 'Each household and user unit that had the plugin switched on, now switched off',
  })
  affectedUnits!: UninstalledPluginUnitDto[];
}
