import type { PluginSecretField, PluginSettingsRead } from '@bge/plugin';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PluginSecretStatusDto } from './plugin-secret-status.response';

/** One declared plugin secret as a settings read lists it: its declaration, localized, and its status (#581). */
export class PluginSecretFieldDto extends PluginSecretStatusDto implements PluginSecretField {
  @ApiProperty({ description: "The secret's label from the plugin manifest, in the request's language" })
  label!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "The secret's description from the plugin manifest, in the request's language; null when it has none",
  })
  description!: string | null;

  @ApiProperty({ description: 'True when the plugin needs it set: until it is, the unit needs configuration' })
  required!: boolean;
}

/**
 * The answer to a settings read (#581): what a settings form needs to draw
 * itself, fill itself in and show which plugin secrets are set. A household
 * admin or a user never receives the plugin manifest, so the read carries the
 * part's schema and secret declarations itself (#228).
 */
export class PluginSettingsResponseDto implements PluginSettingsRead {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: "The settings part's JSON Schema, as the active plugin manifest declares it",
  })
  schema!: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      "A household's or a user's settings only: true when the household's or user's first switch-on must bring " +
      "a settings document. Absent for the server's settings, which a server admin writes apart from any switch.",
  })
  required?: boolean;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The stored settings document. An empty object when nothing is stored: a household or a user that has not ' +
      'switched the plugin on reads an empty document.',
  })
  config!: Record<string, unknown>;

  @ApiPropertyOptional({
    type: [String],
    description:
      "The server's settings only: the hosts the plugin may reach now, from its plugin manifest and these settings, " +
      'each with its port when only that port is allowed. The outbound HTTP policy can still refuse one, such as a ' +
      "private address. Absent for a household's or a user's settings.",
  })
  outboundHosts?: string[];

  @ApiProperty({
    type: [PluginSecretFieldDto],
    description:
      'Each plugin secret the active plugin manifest declares for these settings, in the order it declares them: ' +
      'its label, description and whether it is required, and whether it is set and since when. A value is ' +
      'never returned.',
  })
  secrets!: PluginSecretFieldDto[];
}
