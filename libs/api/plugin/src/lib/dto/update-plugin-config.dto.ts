import { i18nValidationMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';
import { IsObject } from 'class-validator';

/**
 * The payload shape is manifest-defined, so the settings ride under one
 * declared `config` property: the global pipe's `forbidNonWhitelisted`
 * strips undeclared TOP-LEVEL properties, and nesting keeps it from
 * stripping the plugin's own keys. Semantic validation — against the
 * manifest's settings part for the addressed scope, `config.server` or
 * `config.household` (#581) — happens in the runtime service, not here.
 */
export class UpdatePluginConfigDto {
  @ApiProperty({
    description:
      "The full settings object for the addressed scope, validated against the plugin manifest's settings part for it: config.server or config.household",
    type: 'object',
    additionalProperties: true,
  })
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  config!: Record<string, unknown>;
}
