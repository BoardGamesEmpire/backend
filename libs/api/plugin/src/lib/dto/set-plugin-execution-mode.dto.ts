import { PluginExecutionMode } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, ValidateIf } from 'class-validator';

/**
 * A server admin's execution mode override (#197, #579). `mode` is required:
 * a mode sets the override, `null` clears it. ValidateIf, not @IsOptional:
 * @IsOptional would also wave through a body that leaves `mode` out.
 */
export class SetPluginExecutionModeDto {
  @ApiProperty({
    enum: PluginExecutionMode,
    enumName: 'PluginExecutionMode',
    nullable: true,
    description:
      'The execution mode the plugin runs in from the next restart of the process that runs it, or null to ' +
      "clear the choice and let the server decide from the plugin's category. SeparateProcess is refused for a " +
      "category that can't run that way yet.",
  })
  @ValidateIf((dto: { readonly mode?: unknown }) => dto.mode !== null)
  @IsEnum(PluginExecutionMode, { message: i18nValidationMessage('validation.isEnum') })
  mode!: PluginExecutionMode | null;
}
