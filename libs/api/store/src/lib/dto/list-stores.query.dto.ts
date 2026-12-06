import { i18nValidationMessage } from '@bge/i18n';
import { TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Query contract for `GET /stores`: whether to list retired stores too (#933).
 * A retired store is left out by default; a server admin managing the list
 * asks for it.
 */
export class ListStoresQueryDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Include retired stores too, for a server admin managing the list. A retired store can’t be chosen for ' +
      'a copy.',
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeRetired?: boolean;
}
