import { ProductKind } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { CappedOffsetPaginationQueryDto } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { EXPANSIONS_ID_MAX_LENGTH } from './expansions-query.dto';
import {
  ProductKindsParam,
  PublishYearIncludeUnknownParam,
  PublishYearMaxParam,
  PublishYearMinParam,
  SearchLanguageParam,
} from './shared-search-fields.dto';

/**
 * `GET /products/search/for-game` (#1574).
 *
 * The game is named one of two ways: `gatewayId` and `externalId` together, or
 * `gameId` alone. That rule spans fields, so the service enforces it, as for
 * `ExpansionsQueryDto`. Nothing narrows the list by platform or game type: a
 * game's products are listed whole, so only publish year and kinds are taken.
 *
 * `limit` (1 to 100, a page of 20 when absent, read as `pageSize`) and `offset`
 * (0 to 100 000, 0 when absent) come from `CappedOffsetPaginationQueryDto`.
 */
export class ProductsForGameQueryDto extends CappedOffsetPaginationQueryDto(100, 20) {
  @ApiPropertyOptional({
    description:
      'The DataGateway to ask, as a game search result names it. Give this with `externalId`, or give `gameId`.',
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  gatewayId?: string;

  @ApiPropertyOptional({
    description: "The game's external ID at that DataGateway, as a game search result gives it.",
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  externalId?: string;

  @ApiPropertyOptional({
    description:
      "The game's ID on this server. Each of its DataGateway links is asked. Give this, or `gatewayId` and " +
      '`externalId`.',
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  gameId?: string;

  @SearchLanguageParam()
  searchLanguage?: string;

  @PublishYearMinParam()
  publishYearMin?: number;

  @PublishYearMaxParam()
  publishYearMax?: number;

  @PublishYearIncludeUnknownParam()
  publishYearIncludeUnknown?: boolean;

  @ProductKindsParam()
  productKinds?: ProductKind[];
}
