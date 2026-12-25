import type { PluginConfigIssue } from '@bge/plugin';
import type { DiagnosticParams, ManifestIssue } from '@boardgamesempire/plugin-manifest';
import { ManifestErrorCode } from '@boardgamesempire/plugin-manifest';
import type { ApiPropertyOptions } from '@nestjs/swagger';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * OpenAPI models for the bodies that list what is wrong with a plugin
 * manifest, or with the settings and secrets a caller sent (#1173). A client
 * renders each issue from its text, or from its code or keyword and the values
 * behind it, so the whole shape is documented and not only described.
 */

/** `params`, on an issue and on a warning: an open map, since each code or keyword has values of its own (#1173). */
export const DIAGNOSTIC_PARAMS_PROPERTY = {
  type: 'object',
  additionalProperties: {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array', items: { type: 'string' } }],
  },
  description:
    'The values the message is built from, by name: text, numbers, booleans and lists of text, never an object. ' +
    'Which ones are there depends on the code or keyword. A client can use them to say the same thing in its own words.',
} as const satisfies ApiPropertyOptions;

export const DIAGNOSTIC_MESSAGE_DESCRIPTION =
  'What is wrong, in plain language and in the language of the request. Not stable: branch on the code or keyword.';

/** The body's own message: a list when the request body itself fails validation. */
const REFUSAL_MESSAGE_PROPERTY = {
  oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  description:
    'What happened, in the language of the request; a list, with no `code`, when the request body fails validation',
} as const satisfies ApiPropertyOptions;

/** One thing wrong with a plugin manifest. */
export class ManifestIssueDto implements ManifestIssue {
  @ApiProperty({ enum: ManifestErrorCode, enumName: 'ManifestErrorCode', description: 'Which rule was broken' })
  code!: ManifestErrorCode;

  @ApiProperty({
    description: 'Where in the plugin manifest, such as permissions.checks[2].reason.de; <root> for all of it',
  })
  path!: string;

  @ApiProperty({ description: DIAGNOSTIC_MESSAGE_DESCRIPTION })
  message!: string;

  @ApiProperty(DIAGNOSTIC_PARAMS_PROPERTY)
  params!: DiagnosticParams;
}

/** One thing wrong with the settings or secrets a consent unit would hold. */
export class PluginSettingsIssueDto implements PluginConfigIssue {
  @ApiProperty({
    description:
      'The JSON Schema keyword the setting breaks, such as required or type; a keyword starting with secret- for ' +
      'a plugin secret; outbound-host, when the plugin takes a host it connects to from the setting and the value ' +
      "names none; uncheckable, when the settings couldn't be checked at all; or more-issues, when there are " +
      'more problems than the answer lists. When params.nameRefused is true, the keyword is about the name of the ' +
      'setting, not its value',
  })
  keyword!: string;

  @ApiProperty({
    description:
      'The setting or secret the issue is about. A setting is named by its JSON pointer, such as /webhookUrl, one ' +
      'that is missing or not accepted included; empty for the settings as a whole. A secret is secrets.<name>. A ' +
      "name longer than 64 characters is cut, and ends with an ellipsis, when it is a secret's or is the last name in " +
      'the path of a setting that is missing, unknown or badly named. Any other name is given whole.',
  })
  path!: string;

  @ApiProperty({ description: DIAGNOSTIC_MESSAGE_DESCRIPTION })
  message!: string;

  @ApiProperty(DIAGNOSTIC_PARAMS_PROPERTY)
  params!: DiagnosticParams;
}

/** A refusal that may be about a plugin manifest. Its status answers other codes too, which carry no `issues`. */
export class PluginManifestRefusalDto {
  @ApiPropertyOptional({
    description: 'Stable, for a client to act on. PLUGIN_INSTALL_MANIFEST and PLUGIN_UPDATE_MANIFEST carry `issues`.',
  })
  code?: string;

  @ApiProperty(REFUSAL_MESSAGE_PROPERTY)
  message!: string | string[];

  @ApiPropertyOptional({
    type: [ManifestIssueDto],
    description: 'Everything wrong with the plugin manifest, not only the first problem',
  })
  issues?: ManifestIssueDto[];
}

/** A refusal that may be about settings and secrets. Its status answers other codes too, which carry no `issues`. */
export class PluginSettingsRefusalDto {
  @ApiPropertyOptional({
    description:
      'Stable, for a client to act on. PLUGIN_CONFIG_VALIDATION and PLUGIN_UNIT_CONFIG_REQUIRED carry `issues`.',
  })
  code?: string;

  @ApiProperty(REFUSAL_MESSAGE_PROPERTY)
  message!: string | string[];

  @ApiPropertyOptional({
    type: [PluginSettingsIssueDto],
    description:
      'What is wrong with the settings and the secrets together, not only the first problem: up to 100 problems of ' +
      'each, followed by an item whose keyword is more-issues when there are others',
  })
  issues?: PluginSettingsIssueDto[];

  @ApiPropertyOptional({
    description:
      'With PLUGIN_UNIT_CONFIG_REQUIRED: true when a first switch-on sent no settings document and one is required, ' +
      'in which case `issues` is empty',
  })
  documentRequired?: boolean;
}
