import { i18nValidationMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Min } from 'class-validator';

/** `DELETE /users/me/home-layout` and `DELETE /home-layout/default` (#1830). */
export class DeleteHomeLayoutQuery {
  @ApiProperty({
    description:
      'The `version` of the layout as last read. A layout at another version is refused with 409 ' +
      '`HOME_LAYOUT_CHANGED` and the current layout. No layout stored answers 204.',
    type: 'integer',
    minimum: 1,
    example: 3,
  })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  baseVersion!: number;
}
