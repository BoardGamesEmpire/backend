import { i18nValidationMessage } from '@bge/i18n';
import { TransformBoolean } from '@bge/shared';
import { NPM_PACKAGE_NAME_MAX_LENGTH } from '@boardgamesempire/plugin-analysis';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ADVISORY_PACKAGES_MAX } from './install-plugin.dto';
import { PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH } from './post-plugin-artifact.dto';

/**
 * Shape-only validation, as on the install body: whether the acknowledgement
 * is the RIGHT set is the staging's call, and a wrong set comes back as a 409
 * challenge carrying what it expected (#1096).
 *
 * The five properties are validated exactly as `InstallPluginDto` validates
 * them but are declared here again, not shared through a base class: their
 * descriptions speak of an install there and of a staged update here, and a
 * base class would also move `InstallPluginDto`'s documented properties out of
 * their order.
 */
export class StagePluginUpdateDto {
  @ApiProperty({
    description:
      'The checksum of a plugin artifact that was posted for this plugin and has not expired, 64 hexadecimal ' +
      'characters in either case.',
    maxLength: PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH,
  })
  @MaxLength(PLUGIN_ARTIFACT_SHA256_INPUT_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  sha256!: string;

  @ApiPropertyOptional({
    description:
      'Exact re-entry of every forbidden import static analysis found: the `forbiddenImportsToAccept` the ' +
      'artifact read reported.',
    type: [String],
  })
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @IsOptional()
  acknowledgeForbiddenImports?: string[];

  @ApiPropertyOptional({
    description:
      'Exact re-entry of every package with a High or Critical advisory: the `advisoryCheck.packagesToReenter` ' +
      'the artifact read reported.',
    type: [String],
    maxItems: ADVISORY_PACKAGES_MAX,
  })
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayMaxSize(ADVISORY_PACKAGES_MAX, { message: i18nValidationMessage('validation.arrayMaxSize') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @MaxLength(NPM_PACKAGE_NAME_MAX_LENGTH, {
    each: true,
    message: i18nValidationMessage('validation.each.maxLength'),
  })
  @IsOptional()
  acknowledgeAdvisoryPackages?: string[];

  @ApiPropertyOptional({
    description:
      'Stage the update without an advisory check that failed: send true only when the artifact read reported ' +
      '`advisoryCheck.skipConfirmationRequired`.',
    default: false,
  })
  // As `deepScan`: the global pipe's implicit conversion would turn a
  // form-encoded `false` into true.
  @TransformBoolean()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @IsOptional()
  confirmAdvisorySkip?: boolean;

  @ApiPropertyOptional({
    description: 'Also scan node_modules. Its findings only advise; they never block the staged update.',
    default: false,
  })
  // As on the install body: the global pipe's implicit conversion would turn
  // a form-encoded `false` into true.
  @TransformBoolean()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @IsOptional()
  deepScan?: boolean;
}
