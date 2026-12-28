import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/** The switch for a plugin's scheduled update check (#1099). The field is required. */
export class SetPluginUpdateCheckDto {
  @ApiProperty({
    description:
      "Whether the server asks for newer releases of this plugin on a schedule, contacting its registry's address " +
      'and the address its manifest names. Off by default; "check now" works either way.',
  })
  // Read as sent: implicit conversion would read any text, "false" too, as true.
  @TransformAsSent()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  enabled!: boolean;
}
