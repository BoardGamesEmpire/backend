import type { HouseholdPlugin } from '@bge/database';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION, PluginSecretStatusDto } from './plugin-secret-status.response';
import { PluginRowDto } from './plugin-update.response';

/**
 * OpenAPI models for the answers to the writes that return the row they
 * changed: the plugin's row (the server settings PATCH, enable, disable and
 * the update rejection) or a household's unit enablement (its settings PATCH
 * and its switch-off). Each lists the declared plugin secrets' status beside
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
