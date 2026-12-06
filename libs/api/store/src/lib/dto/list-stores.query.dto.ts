import { i18nValidationMessage } from '@bge/i18n';
import { TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Query contract for `GET /stores`: whether to list retired stores too (#933).
 * A retired store is left out by default, and stays readable wherever a copy
 * already names it.
 */
export class ListStoresQueryDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Include retired stores. A retired store can no longer be chosen for a copy, but one a copy already ' +
      'names stays visible, so a client that edits such a copy asks for them.',
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeRetired?: boolean;
}
