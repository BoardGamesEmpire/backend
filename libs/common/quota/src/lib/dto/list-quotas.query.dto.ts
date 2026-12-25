import { QuotaScope } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { DefaultPaginationQueryDto } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsOptional } from 'class-validator';
import type { QuotaResource } from '../constants/quota-resource';
import { QUOTA_RESOURCES } from '../constants/quota-resource';

/**
 * Query contract for `GET /quotas` (#374): the #230 page contract plus two
 * filters. They narrow what the request asks for, never what the caller may
 * read.
 */
export class ListQuotasQueryDto extends DefaultPaginationQueryDto {
  @ApiPropertyOptional({
    enum: QuotaScope,
    enumName: 'QuotaScope',
    description: 'Only quotas at this scope, its default quotas included',
  })
  @IsOptional()
  @IsEnum(QuotaScope, { message: i18nValidationMessage('validation.isEnum') })
  scope?: QuotaScope;

  @ApiPropertyOptional({ enum: QUOTA_RESOURCES, description: 'Only quotas on this quota resource' })
  @IsOptional()
  @IsIn(QUOTA_RESOURCES, { message: i18nValidationMessage('validation.isIn') })
  resource?: QuotaResource;
}
