import type { PluginSettingsRead } from '@bge/plugin';
import { ApiProperty } from '@nestjs/swagger';
import { PLUGIN_SECRET_STATUS_LIST_DESCRIPTION, PluginSecretStatusDto } from './plugin-secret-status.response';

/**
 * The answer to a settings read (#581): what the form needs to fill itself
 * in and to show which plugin secrets are set. Not the schema: the client
 * already has the plugin manifest, which carries it.
 */
export class PluginSettingsResponseDto implements PluginSettingsRead {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The stored settings document. An empty object when nothing is stored: a household that has not switched ' +
      'the plugin on reads an empty document.',
  })
  config!: Record<string, unknown>;

  @ApiProperty({ type: [PluginSecretStatusDto], description: PLUGIN_SECRET_STATUS_LIST_DESCRIPTION })
  secrets!: PluginSecretStatusDto[];
}
