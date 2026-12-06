import { i18nValidationMessage } from '@bge/i18n';
import { TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class UninstallPluginDto {
  @ApiPropertyOptional({
    description:
      "Also reset the server's settings and delete the retained household and user settings rows. Defaults to false — an uninstalled plugin keeps them for a reinstall. Plugin secrets are deleted by every uninstall, whatever its value.",
    default: false,
  })
  // The global pipe's implicit conversion coerces with `Boolean(value)`, so a
  // form-encoded `purgeData=false` (the app parses urlencoded bodies) would
  // arrive as TRUE and delete the config rows the caller just opted out of
  // deleting. `@TransformBoolean` reads the raw value instead.
  @TransformBoolean()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @IsOptional()
  purgeData?: boolean;
}
