import { i18nValidationMessage } from '@bge/i18n';
import { NotLessThanProperty, TransformBoolean } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import type { SearchableContentType } from '../search-filter';
import { SEARCHABLE_CONTENT_TYPES } from '../search-filter';
import { INT32_MAX, TransformRangeBound } from './range-bound';
import { SharedSearchFieldsDto } from './shared-search-fields.dto';

export { SEARCH_QUERY_MAX_LENGTH } from './shared-search-fields.dto';

/**
 * The fields a game search takes over REST and over the WebSocket, declared
 * once so a rule can't change in one copy alone (#565). What a product search
 * takes too is on {@link SharedSearchFieldsDto} (#1574).
 */
export abstract class SearchFieldsDto extends SharedSearchFieldsDto {
  /**
   * Content types to narrow the search to: only games of one of them are
   * found, so a page can come back shorter than the limit. Null doesn't
   * narrow either.
   */
  @IsOptional()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsIn(SEARCHABLE_CONTENT_TYPES, { each: true, message: i18nValidationMessage('validation.each.isIn') })
  contentTypes?: SearchableContentType[] | null;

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
}
