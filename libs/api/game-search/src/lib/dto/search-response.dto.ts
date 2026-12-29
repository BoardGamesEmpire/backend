import { GameType } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { ResolvedGameTypeFilter } from '../search-filter';
import type { WsGameSearchResult } from './search-outbound.dto';

/**
 * Unified REST response that collapses the multi-frame WS protocol
 * (search:result, search:source_done, search:error, etc.) into a
 * single JSON payload.
 */
export class SearchResponseDto {
  @ApiProperty({ description: 'Correlation ID echoed from the request' })
  correlationId!: string;

  @ApiProperty({
    description: 'Search results grouped by source (gateway ID or "local")',
    type: 'object',
    additionalProperties: { type: 'array', items: { type: 'object' } },
  })
  resultsBySource!: Record<string, WsGameSearchResult[]>;

  @ApiPropertyOptional({
    description:
      'What failed, by source, each with a `message`: a gateway ID; or, for a search, "local" when the game catalog ' +
      'could not be read, and "coordinator" when the search of the DataGateways failed or did not finish within 15 ' +
      'seconds, so some of them may be missing from the answer.',
    type: 'object',
    additionalProperties: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  })
  errors?: Record<string, { message: I18nMessage | string }>;

  @ApiPropertyOptional({
    description: 'Sources that reported rate limiting',
    type: 'array',
    items: { type: 'string' },
  })
  rateLimitedSources?: string[];

  @ApiPropertyOptional({
    description: 'Sources that were unavailable',
    type: 'array',
    items: { type: 'string' },
  })
  unavailableSources?: string[];

  @ApiPropertyOptional({
    description:
      "Sources not asked, because they can't filter by a player-count or play-time range the search gave without keeping unknown values",
    type: 'array',
    items: { type: 'string' },
  })
  unfilterableSources?: string[];
}

/** The game type lists a search ran with, the default included (#1570). */
export class ResolvedGameTypeFilterDto implements ResolvedGameTypeFilter {
  @ApiProperty({ enum: GameType, enumName: 'GameType', isArray: true })
  gameTypes!: GameType[];

  @ApiProperty({ enum: GameType, enumName: 'GameType', isArray: true })
  excludedGameTypes!: GameType[];
}

/**
 * A `GET /games/search` answer, which also says what it was filtered by. Apart
 * from {@link SearchResponseDto}, since expansions and families take no filter.
 */
export class GameSearchResponseDto extends SearchResponseDto {
  @ApiProperty({ type: ResolvedGameTypeFilterDto })
  filter!: ResolvedGameTypeFilterDto;
}
