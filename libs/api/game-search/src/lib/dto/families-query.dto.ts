import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { CappedOffsetPaginationQueryDto, FAMILY_GAMES_MAX_LIMIT } from '@bge/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { EXPANSIONS_ID_MAX_LENGTH } from './expansions-query.dto';

/** A family's page size when the request names none (#1450). */
export const FAMILY_GAMES_DEFAULT_LIMIT = 20;

/**
 * `GET /games/search/families` (#1450).
 *
 * The families are named one of two ways, each at the DataGateway `gatewayId`
 * names: `externalId`, a game whose families are each listed, or
 * `familyExternalId`, one family. That rule spans fields, so the service
 * enforces it rather than a decorator, as for `ExpansionsQueryDto`.
 *
 * `limit` (1 to 50, a page of 20 when absent, read as `pageSize`) and `offset`
 * (0 to 100 000, 0 when absent) come from `CappedOffsetPaginationQueryDto`.
 * They page each family listed, and both reach the coordinator, whose cache
 * keys each page by them.
 */
export class FamiliesQueryDto extends CappedOffsetPaginationQueryDto(
  FAMILY_GAMES_MAX_LIMIT,
  FAMILY_GAMES_DEFAULT_LIMIT,
) {
  @ApiProperty({
    description: 'The DataGateway to ask, as a game search result names it.',
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  gatewayId!: string;

  @ApiPropertyOptional({
    description:
      "A game's external ID at that DataGateway, as a game search result gives it. Each of the game's families " +
      'is listed. Give this or `familyExternalId`, not both.',
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  externalId?: string;

  @ApiPropertyOptional({
    description:
      "A family's external ID at that DataGateway, as an earlier answer of this route gives it, to page through " +
      'that family alone. Give this or `externalId`, not both.',
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  familyExternalId?: string;

  @ApiPropertyOptional({
    description:
      'The language to ask the DataGateways in, as a language tag such as "pt-BR". A DataGateway may ignore it. ' +
      'Defaults to your preferred language. It never leaves a game out.',
    maxLength: LANGUAGE_TAG_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  searchLanguage?: string;
}
