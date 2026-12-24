import { PluginReleaseChannel } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayNotEmpty, ArrayUnique, IsArray, IsBoolean, IsEnum, IsOptional, ValidateIf } from 'class-validator';

/**
 * A server admin's change to a registry source (#1101). Each field is
 * optional, and one left out is left as it is.
 */
export class UpdatePluginRegistrySourceDto {
  @ApiPropertyOptional({
    description:
      'False switches the registry off: it is left out of the read of every registry, and no new plugin artifact ' +
      'is taken from it. One already received can still be installed, with a warning, and plugins already installed from it are ' +
      'untouched.',
  })
  // Not IsOptional, which would let a null through.
  @ValidateIf((_, value: unknown) => value !== undefined)
  // Read as sent: implicit conversion would turn "false" into true.
  @TransformAsSent()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  enabled?: boolean;

  @ApiPropertyOptional({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    nullable: true,
    description:
      "The release channels enabled for this registry, in place of the server's; at least one. Null goes back " +
      "to the server's.",
  })
  @IsOptional()
  @TransformAsSent()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @ArrayUnique({ message: i18nValidationMessage('validation.arrayUnique') })
  @IsEnum(PluginReleaseChannel, { each: true, message: i18nValidationMessage('validation.each.isEnum') })
  releaseChannels?: PluginReleaseChannel[] | null;
}
