import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * The longest DataGateway id, external ID or game id the route accepts
 * (#1067). Each DataGateway checks its own external IDs' format, so this only
 * bounds what reaches the coordinator, whose expansions cache each one keys.
 */
export const EXPANSIONS_ID_MAX_LENGTH = 128;

/**
 * `GET /games/search/expansions` (#1067).
 *
 * The base game is named one of two ways: `gatewayId` and `externalId`
 * together, or `gameId` alone. That rule spans fields, so the service enforces
 * it rather than a decorator, as `CreateGameShareDto`'s recipient does.
 */
export class ExpansionsQueryDto {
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
    description: "The base game's external ID at that DataGateway, as a game search result gives it.",
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  externalId?: string;

  @ApiPropertyOptional({
    description:
      "The base game's ID on this server. Each of its DataGateway links is asked. Give this, or `gatewayId` and `externalId`.",
    maxLength: EXPANSIONS_ID_MAX_LENGTH,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(EXPANSIONS_ID_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  gameId?: string;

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
