import { i18nValidationMessage } from '@bge/i18n';
import { TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Query contract for `GET /stores`: whether to list retired stores too (#933).
 * A retired store is left out by default. The flag is open to anyone, like
 * the list: a retired store still shows on the copies that name it, so
 * listing it reveals nothing a reader can't already see.
 */
export class ListStoresQueryDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Include retired stores too. Open to anyone, like the list; a server admin managing the list is the ' +
      'usual asker. A retired store can’t be chosen for a copy.',
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeRetired?: boolean;
}
