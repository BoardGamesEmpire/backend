import type { I18nMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';

/** The codes of a registry warning, as OpenAPI lists them (#1101). */
export const REGISTRY_WARNING_CODES = ['PLUGIN_REGISTRY_SWITCHED_OFF', 'PLUGIN_REGISTRY_REMOVED'] as const;

/**
 * That the registry a version came from is switched off or removed on this
 * server (#1101). The version can still be installed or approved, so this is
 * how a server admin learns that the registry may no longer be trusted.
 */
export class RegistryWarningDto {
  @ApiProperty({ enum: REGISTRY_WARNING_CODES, description: 'Whether the registry is switched off or removed' })
  code!: (typeof REGISTRY_WARNING_CODES)[number];

  // The runtime value is a deferred translation, and the response carries it as
  // text in the request's locale.
  @ApiProperty({ type: String, description: 'The warning, in plain language' })
  message!: I18nMessage;

  @ApiProperty({ description: 'The registry the version came from' })
  registrySlug!: string;
}

/** The OpenAPI property of a nullable registry warning, worded once for every answer that has one. */
export const REGISTRY_WARNING_PROPERTY = {
  type: RegistryWarningDto,
  nullable: true,
  description:
    'A warning when the plugin registry this version came from is switched off or removed on this server, as of ' +
    'this answer. Nothing has to be confirmed. Null when the registry is in use, or the version came from none.',
} as const;
