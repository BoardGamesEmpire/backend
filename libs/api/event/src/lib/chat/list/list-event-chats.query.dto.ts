import { i18nValidationMessage } from '@bge/i18n';
import { DefaultPaginationQueryDto, TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Query contract for `GET /event-chats` (#1874): the #230 page contract plus
 * whether to list the chats of archived events. It is a class of its own, so a
 * filter added to `GET /events` later isn't accepted here.
 */
export class ListEventChatsQueryDto extends DefaultPaginationQueryDto {
  @ApiPropertyOptional({ default: false, description: 'Include the chats of archived events (#1874)' })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeArchived?: boolean;
}
