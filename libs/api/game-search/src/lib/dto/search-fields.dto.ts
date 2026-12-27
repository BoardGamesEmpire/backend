import { GameType, PlatformType } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import {
  CappedOffsetPaginationQueryDto,
  GAME_SEARCH_MAX_GATEWAY_IDS,
  NotLessThanProperty,
  TransformBoolean,
  TransformCutPast,
} from '@bge/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { SearchableContentType } from '../search-filter';
import { SEARCHABLE_CONTENT_TYPES } from '../search-filter';
import { INT32_MAX, INT32_MIN, TransformRangeBound } from './range-bound';

/** The longest query a search takes: far more than a title search needs (#1969). */
export const SEARCH_QUERY_MAX_LENGTH = 200;

/** The longest DataGateway id a search may name; ids are cuids, far shorter (#1946). */
const MAX_GATEWAY_ID_LENGTH = 128;

/**
 * The fields a game search takes over REST and over the WebSocket, declared
 * once so a rule can't change in one copy alone (#565).
 *
 * Only what both transports read the same way lives here. REST splits its
 * list fields from comma-separated query strings, which a WebSocket frame
 * mustn't accept, so `SearchQueryDto` redeclares those to add the split.
 */
export abstract class SearchFieldsDto extends CappedOffsetPaginationQueryDto(100, 20) {
  @ApiProperty({ description: 'Search query string', maxLength: SEARCH_QUERY_MAX_LENGTH })
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(SEARCH_QUERY_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  query!: string;

  /**
   * Gateway IDs to include in the search. Each one is searched, so the list is
   * capped, and cut one past the cap before its entries are checked (#1946).
   * A repeated id is searched once: the coordinator drops the repeats.
   */
  @IsOptional()
  @TransformCutPast(GAME_SEARCH_MAX_GATEWAY_IDS)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayMaxSize(GAME_SEARCH_MAX_GATEWAY_IDS, { message: i18nValidationMessage('validation.arrayMaxSize') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @Length(1, MAX_GATEWAY_ID_LENGTH, { each: true, message: i18nValidationMessage('validation.each.isLength') })
  gatewayIds?: string[] | null;

  /**
   * Platform types to narrow the search to: only games on a platform of one
   * of them are found, so a page can come back shorter than the limit. Null,
   * which validation lets through as it does a missing list, doesn't narrow.
   */
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(Object.values(PlatformType), { each: true, message: i18nValidationMessage('validation.each.isIn') })
  platformTypes?: PlatformType[] | null;

  /**
   * Content types to narrow the search to: only games of one of them are
   * found, so a page can come back shorter than the limit. Null doesn't
   * narrow either.
   */
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(SEARCHABLE_CONTENT_TYPES, { each: true, message: i18nValidationMessage('validation.each.isIn') })
  contentTypes?: SearchableContentType[] | null;

  @ApiPropertyOptional({
    description:
      'Game types to find: only games of one of them are found, never a game with no game type, so a page can ' +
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
      'Game types to leave out; every other game is found, one with no game type included. A search that names ' +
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

  /**
   * The earliest publish year to find, inclusive (#719). A year before the
   * common era is negative. Null, as a frame can send it, doesn't narrow.
   */
  @ApiPropertyOptional({
    description:
      'Earliest publish year to find, inclusive; negative before the common era. Only games published from it ' +
      'are found, so a page can come back shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(INT32_MIN, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @Type(() => Number)
  @TransformRangeBound()
  publishYearMin?: number | null;

  /** The latest publish year to find, inclusive, and not below the earliest. */
  @ApiPropertyOptional({
    description:
      'Latest publish year to find, inclusive, and not less than publishYearMin. Only games published up to it ' +
      'are found, so a page can come back shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(INT32_MIN, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @NotLessThanProperty('publishYearMin')
  @Type(() => Number)
  @TransformRangeBound()
  publishYearMax?: number | null;

  /**
   * Whether a publish-year range keeps games with no known year, which it
   * otherwise leaves out. With neither bound given it narrows nothing.
   */
  @ApiPropertyOptional({
    description:
      'Keep games with no known publish year in a publish-year range, which otherwise leaves them out. ' +
      'Without publishYearMin or publishYearMax it changes nothing.',
    type: Boolean,
    default: false,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  publishYearIncludeUnknown?: boolean | null;

  /**
   * The fewest players a game must support, at least 1 (#869). A game is
   * found when it supports every count from this to `playerCountMax`, and a
   * bound alone is that one count. Null doesn't narrow.
   */
  @ApiPropertyOptional({
    description:
      'Fewest players, at least 1. Only games that support every player count from playerCountMin to ' +
      'playerCountMax are found, and either alone is one count, so playerCountMin=5 finds games for 5 players. ' +
      'A page can come back shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @Type(() => Number)
  @TransformRangeBound()
  playerCountMin?: number | null;

  /** The most players a game must support, and not below the fewest. */
  @ApiPropertyOptional({
    description:
      'Most players, not less than playerCountMin. Only games that support every player count from ' +
      'playerCountMin to playerCountMax are found, and either alone is one count, so playerCountMax=4 finds ' +
      'games for 4 players. A page can come back shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @NotLessThanProperty('playerCountMin')
  @Type(() => Number)
  @TransformRangeBound()
  playerCountMax?: number | null;

  /**
   * Whether a player-count range keeps games missing either player count,
   * which it otherwise leaves out. With neither bound given it narrows nothing.
   */
  @ApiPropertyOptional({
    description:
      'Keep games missing either player count in a player-count range, which otherwise leaves them out. ' +
      'Without playerCountMin or playerCountMax it changes nothing.',
    type: Boolean,
    default: false,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  playerCountIncludeUnknown?: boolean | null;

  /**
   * The shortest play time to find, in minutes, inclusive (#869). A game is
   * found when its whole play time is at least this long, and a game with
   * one play time takes that long. Null doesn't narrow.
   */
  @ApiPropertyOptional({
    description:
      'Shortest play time to find, in minutes, inclusive. Only games whose whole play time is at least this ' +
      'long are found, and a game with one play time takes that long. A page can come back shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(0, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @Type(() => Number)
  @TransformRangeBound()
  playTimeMin?: number | null;

  /** The longest play time to find, in minutes, inclusive, and not below the shortest. */
  @ApiPropertyOptional({
    description:
      'Longest play time to find, in minutes, inclusive, and not less than playTimeMin. Only games whose whole ' +
      'play time fits within it are found, and a game with one play time takes that long. A page can come back ' +
      'shorter than the limit.',
    type: 'integer',
    format: 'int32',
  })
  @IsOptional()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(0, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @NotLessThanProperty('playTimeMin')
  @Type(() => Number)
  @TransformRangeBound()
  playTimeMax?: number | null;

  /**
   * Whether a play-time range keeps games with no known play time, which it
   * otherwise leaves out. With neither bound given it narrows nothing.
   */
  @ApiPropertyOptional({
    description:
      'Keep games with no known play time in a play-time range, which otherwise leaves them out. ' +
      'Without playTimeMin or playTimeMax it changes nothing.',
    type: Boolean,
    default: false,
  })
  @IsOptional()
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  @TransformBoolean()
  playTimeIncludeUnknown?: boolean | null;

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

  @ApiPropertyOptional({
    description:
      'The language to ask the DataGateways in, as a language tag such as "pt-BR". A DataGateway may ignore it. ' +
      'Defaults to your preferred language. It never leaves a game out.',
    maxLength: LANGUAGE_TAG_MAX_LENGTH,
    nullable: true,
    type: String,
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(LANGUAGE_TAG_MAX_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  searchLanguage?: string | null;
}
