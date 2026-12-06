import type { PluginSecretStatus } from '@bge/plugin';
import { ApiProperty } from '@nestjs/swagger';

/** Swagger's description of a response's `secrets` list, beside the `config` it shows (#581). */
export const PLUGIN_SECRET_STATUS_LIST_DESCRIPTION =
  'Each plugin secret the active plugin manifest declares for these settings, in the order it declares them, ' +
  'with whether it is set and since when. A value is never returned.';

/** One declared plugin secret as a response lists it: whether it is set, and since when; never its value (#581). */
export class PluginSecretStatusDto implements PluginSecretStatus {
  @ApiProperty({ description: 'The name the plugin manifest declares the secret by' })
  name!: string;

  @ApiProperty({ description: 'True when a value is set' })
  set!: boolean;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the value was last set; null while none is',
  })
  updatedAt!: Date | null;
}

/**
 * Swagger's description of a `secrets` list that a write which returns its
 * row reads after it commits (#581): a failed read leaves the list out
 * rather than failing a write that stands.
 */
export const PLUGIN_SECRET_STATUS_AFTER_COMMIT_DESCRIPTION =
  `${PLUGIN_SECRET_STATUS_LIST_DESCRIPTION} A settings write always lists them; a switch or an update ` +
  'approval or rejection leaves the list out when it could not be read after the write committed, and the ' +
  'write still stands.';
