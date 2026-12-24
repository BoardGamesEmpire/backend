import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUrl, MaxLength, NotContains } from 'class-validator';

/** The longest index address a registry source takes (#1101). */
export const PLUGIN_REGISTRY_INDEX_URL_MAX_LENGTH = 2048;

export class AddPluginRegistrySourceDto {
  @ApiProperty({
    description:
      "The address of the registry's index, http or https, with no user name or password. The server reads it " +
      "now, and the registry's slug and name come from it. The address can't be changed later.",
    maxLength: PLUGIN_REGISTRY_INDEX_URL_MAX_LENGTH,
    example: 'https://plugins.example.org/registry/index.json',
  })
  @TransformAsSent()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(PLUGIN_REGISTRY_INDEX_URL_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  // A registry may sit on the operator's own network, so a host needs no
  // top-level domain. What the server may reach is the outbound HTTP policy's.
  @IsUrl(
    { protocols: ['https', 'http'], require_protocol: true, require_tld: false, allow_underscores: true },
    { message: i18nValidationMessage('validation.isUrl') },
  )
  // `IsUrl` accepts a NUL byte in the path, and Postgres refuses it in text.
  @NotContains('\u0000', { message: i18nValidationMessage('validation.noNullCharacter') })
  indexUrl!: string;
}
