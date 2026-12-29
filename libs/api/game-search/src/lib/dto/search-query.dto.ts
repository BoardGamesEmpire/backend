import { GameType, PlatformType } from '@bge/database';
import { GAME_SEARCH_MAX_GATEWAY_IDS, TransformCutPast, TransformList } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import type { SearchableContentType } from '../search-filter';
import { SEARCHABLE_CONTENT_TYPES } from '../search-filter';
import { SearchFieldsDto } from './search-fields.dto';

/**
 * A REST game search. The list fields are redeclared only to split a
 * comma-separated query string: their validators stay on the base (#565).
 * `gatewayIds` is cut below the split, which builds the list and drops its
 * blank entries (#1946).
 */
export class SearchQueryDto extends SearchFieldsDto {
  @ApiPropertyOptional({
    description: 'Comma-separated gateway IDs to include. Empty = all active gateways.',
    type: String,
  })
  @TransformList()
  @TransformCutPast(GAME_SEARCH_MAX_GATEWAY_IDS)
  override gatewayIds?: string[];

  @ApiPropertyOptional({
    description:
      'Comma-separated platform types. Only games on a platform of one of them are found, ' +
      'so a page can come back shorter than the limit.',
    enum: PlatformType,
    isArray: true,
  })
  @TransformList()
  override platformTypes?: PlatformType[];

  @ApiPropertyOptional({
    description:
      'Comma-separated content types. Only games of one of them are found, ' +
      'so a page can come back shorter than the limit.',
    enum: SEARCHABLE_CONTENT_TYPES,
    isArray: true,
  })
  @TransformList()
  override contentTypes?: SearchableContentType[];

  @ApiPropertyOptional({
    description:
      'Comma-separated game types to find; a game with no game type is then not found. Naming this list, even ' +
      'empty, turns off the default, which leaves out tabletop RPGs and trading card games.',
    enum: GameType,
    enumName: 'GameType',
    isArray: true,
  })
  @TransformList()
  override gameTypes?: GameType[];

  @ApiPropertyOptional({
    description:
      'Comma-separated game types to leave out. A search that names neither this list nor gameTypes leaves out ' +
      'tabletop RPGs and trading card games; `excludedGameTypes=` searches everything.',
    enum: GameType,
    enumName: 'GameType',
    isArray: true,
  })
  @TransformList()
  override excludedGameTypes?: GameType[];

  // `limit` (capped at 100, local page size 20 when absent) and `offset` (bounded
  // by DEFAULT_MAX_OFFSET, default 0) are inherited from
  // CappedOffsetPaginationQueryDto — see #17 and #403. Search stays
  // offset-native rather than page-based because the value is forwarded to
  // gateways and their upstream vendor APIs unchanged (#230).
}
