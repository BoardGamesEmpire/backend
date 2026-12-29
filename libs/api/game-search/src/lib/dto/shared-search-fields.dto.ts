import { GameType, PlatformType, ProductKind } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import {
  CappedOffsetPaginationQueryDto,
  GAME_SEARCH_MAX_GATEWAY_IDS,
  NotLessThanProperty,
  TransformBoolean,
  TransformList,
} from '@bge/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { INT32_MAX, INT32_MIN, TransformRangeBound } from './range-bound';

/** The longest query a search takes: far more than a title search needs (#1969). */
export const SEARCH_QUERY_MAX_LENGTH = 200;

/** The longest DataGateway id a search may name; ids are cuids, far shorter (#1946). */
const MAX_GATEWAY_ID_LENGTH = 128;

/*
 * The fields a search and a game's product list both take are decorators, so
 * that each rule is written once however the DTOs are shaped (#565, #1574).
 */

/** The earliest publish year to find, inclusive (#719). A year before the common era is negative. */
export const PublishYearMinParam = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Earliest publish year to find, inclusive; negative before the common era. Nothing published earlier is ' +
        'found, so a page can come back shorter than the limit.',
      type: 'integer',
      format: 'int32',
    }),
    IsOptional(),
    IsInt({ message: i18nValidationMessage('validation.isInt') }),
    Min(INT32_MIN, { message: i18nValidationMessage('validation.min') }),
    Max(INT32_MAX, { message: i18nValidationMessage('validation.max') }),
    Type(() => Number),
    TransformRangeBound(),
  );

/** The latest publish year to find, inclusive, and not below the earliest. */
export const PublishYearMaxParam = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Latest publish year to find, inclusive, and not less than publishYearMin. Nothing published later is ' +
        'found, so a page can come back shorter than the limit.',
      type: 'integer',
      format: 'int32',
    }),
    IsOptional(),
    IsInt({ message: i18nValidationMessage('validation.isInt') }),
    Min(INT32_MIN, { message: i18nValidationMessage('validation.min') }),
    Max(INT32_MAX, { message: i18nValidationMessage('validation.max') }),
    NotLessThanProperty('publishYearMin'),
    Type(() => Number),
    TransformRangeBound(),
  );

/**
 * Whether a publish-year range keeps results with no known year, which it
 * otherwise leaves out. With neither bound given it narrows nothing.
 */
export const PublishYearIncludeUnknownParam = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Keep results with no known publish year in a publish-year range, which otherwise leaves them out. ' +
        'Without publishYearMin or publishYearMax it changes nothing.',
      type: Boolean,
      default: false,
    }),
    IsOptional(),
    IsBoolean({ message: i18nValidationMessage('validation.isBoolean') }),
    TransformBoolean(),
  );

export const SearchLanguageParam = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'The language to ask the DataGateways in, as a language tag such as "pt-BR". A DataGateway may ignore it. ' +
        'Defaults to your preferred language. It never leaves a result out.',
      maxLength: LANGUAGE_TAG_MAX_LENGTH,
      nullable: true,
      type: String,
    }),
    IsOptional(),
    IsString({ message: i18nValidationMessage('validation.isString') }),
    MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') }),
  );

/** The kinds of product to find, comma-separated. None narrows nothing. */
export const ProductKindsParam = () =>
  applyDecorators(
    ApiPropertyOptional({
      description: 'Comma-separated kinds of product to find. Empty or left out finds every kind.',
      enum: ProductKind,
      enumName: 'ProductKind',
      isArray: true,
    }),
    TransformList(),
    IsOptional(),
    IsArray({ message: i18nValidationMessage('validation.isArray') }),
    IsIn(Object.values(ProductKind), { each: true, message: i18nValidationMessage('validation.each.isIn') }),
  );

/**
 * The fields a game search and a product search both take, declared once so a
 * rule can't change in one copy alone (#565, #1574). `SearchFieldsDto` adds
 * the ones only games have.
 *
 * Only what every transport reads the same way lives here. REST splits its
 * list fields from comma-separated query strings, which a WebSocket frame
 * mustn't accept, so each REST DTO redeclares those to add the split. Each
 * DTO also cuts `gatewayIds` itself: a transform here would run before a
 * subclass's own, and so cut REST's list before it is split (#1574).
 */
export abstract class SharedSearchFieldsDto extends CappedOffsetPaginationQueryDto(100, 20) {
  /** Never empty: gRPC drops an empty string, so a DataGateway would be asked for no query at all (#1574). */
  @ApiProperty({ description: 'Search query string', minLength: 1, maxLength: SEARCH_QUERY_MAX_LENGTH })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  @MaxLength(SEARCH_QUERY_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  query!: string;

  /**
   * Gateway IDs to include in the search. Each one is searched, so the list is
   * capped, and each transport's DTO cuts it one past the cap before its
   * entries are checked (#1946).
   * A repeated id is searched once: the coordinator drops the repeats.
   */
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayMaxSize(GAME_SEARCH_MAX_GATEWAY_IDS, { message: i18nValidationMessage('validation.arrayMaxSize') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @Length(1, MAX_GATEWAY_ID_LENGTH, { each: true, message: i18nValidationMessage('validation.each.isLength') })
  gatewayIds?: string[] | null;

  /**
   * Platform types to narrow the search to: only results on a platform of one
   * of them are found, so a page can come back shorter than the limit. Null,
   * which validation lets through as it does a missing list, doesn't narrow.
   */
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(Object.values(PlatformType), { each: true, message: i18nValidationMessage('validation.each.isIn') })
  platformTypes?: PlatformType[] | null;

  @ApiPropertyOptional({
    description:
      'Game types to find: only results of one of them are found, never one with no game type, so a page can ' +
      'come back shorter than the limit. Naming this list, even empty, turns off the default, which leaves out tabletop RPGs and trading card games.',
    enum: GameType,
    enumName: 'GameType',
    isArray: true,
    nullable: true,
  })
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(Object.values(GameType), { each: true, message: i18nValidationMessage('validation.each.isIn') })
  gameTypes?: GameType[] | null;

  @ApiPropertyOptional({
    description:
      'Game types to leave out; everything else is found, a result with no game type included. A search that names ' +
      'neither this list nor gameTypes leaves out tabletop RPGs and trading card games. Send it empty to search ' +
      'everything.',
    enum: GameType,
    enumName: 'GameType',
    isArray: true,
    nullable: true,
  })
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(Object.values(GameType), { each: true, message: i18nValidationMessage('validation.each.isIn') })
  excludedGameTypes?: GameType[] | null;

  /** The earliest publish year to find. Null, as a frame can send it, doesn't narrow. */
  @PublishYearMinParam()
  publishYearMin?: number | null;

  @PublishYearMaxParam()
  publishYearMax?: number | null;

  @PublishYearIncludeUnknownParam()
  publishYearIncludeUnknown?: boolean | null;

  /**
   * Whether to include the local DB in the search.
   * Defaults to true — local results are always fast-pathed in parallel.
   */
  @ApiPropertyOptional({ description: 'Include local DB results', default: true })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeLocal?: boolean = true;

  /**
   * Whether to include external sources in the search.
   * Defaults to true — external results are always fast-pathed in parallel.
   * Asking the DataGateways takes `read:data_gateway:search`, which an
   * anonymous user lacks, so such an actor sends `false` (#1076).
   */
  @ApiPropertyOptional({
    description:
      'Ask the DataGateways as well. An actor who may not ask them, such as an anonymous user, is refused ' +
      'unless this is false.',
    default: true,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  includeExternal?: boolean = true;

  @SearchLanguageParam()
  searchLanguage?: string | null;
}
