import { FamilyType } from '@bge/database';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import type { WsSearchErrorPayload } from './search-outbound.dto';
import { SearchResponseDto } from './search-response.dto';

/** Which family an entry of `GET /games/search/families` lists (#1450). */
export class FamilyHeaderDto {
  @ApiProperty({ description: "The family's external ID at the DataGateway, to page through it alone." })
  externalId!: string;

  @ApiPropertyOptional({
    description: "The family's name, as the DataGateway sent it. Sent only when the families were read from a game.",
  })
  name?: string;

  @ApiPropertyOptional({
    description: 'Whether the family is a series or a universe. Sent only when the families were read from a game.',
    enum: FamilyType,
    enumName: 'FamilyType',
  })
  kind?: FamilyType;
}

/**
 * One family's page of games, in the shape of a `GET /games/search` answer
 * for one DataGateway (#1450). The correlation ID is the envelope's, and a
 * family has no search filter, so there are no unfilterable sources.
 */
export class FamilyAnswerDto extends OmitType(SearchResponseDto, ['correlationId', 'unfilterableSources'] as const) {
  @ApiProperty({ type: FamilyHeaderDto })
  family!: FamilyHeaderDto;

  @ApiPropertyOptional({
    description:
      'How many games the family has at the DataGateway, counting every page, when it says. It can count some the ' +
      'pages never list, so page by `hasMore`.',
    minimum: 0,
  })
  total?: number;

  @ApiPropertyOptional({
    description:
      'Whether to ask for another page, at `offset + limit`. The last page can be empty. Not sent when this page ' +
      'failed, was rate limited or was cut short: ask for the same page again.',
  })
  hasMore?: boolean;
}

/** `GET /games/search/families` (#1450). */
export class FamiliesResponseDto {
  @ApiProperty({ description: 'Correlation ID of this request' })
  correlationId!: string;

  @ApiProperty({
    description: "Each family's page of games, in the order the DataGateway lists the game's families.",
    type: [FamilyAnswerDto],
  })
  families!: FamilyAnswerDto[];

  @ApiPropertyOptional({
    description:
      "The DataGateway's error, keyed by its id, when it failed once asked for the game whose families were asked for.",
    type: 'object',
    additionalProperties: { type: 'object' },
  })
  errors?: Record<string, Pick<WsSearchErrorPayload, 'message'>>;

  @ApiPropertyOptional({
    description: 'The DataGateway, when it was rate limited while the game whose families were asked for was read.',
    type: 'array',
    items: { type: 'string' },
  })
  rateLimitedSources?: string[];

  @ApiPropertyOptional({
    description:
      'The DataGateway, when it is unknown, disabled, not allowed to fetch games or not reachable, or did not ' +
      'answer within 15 seconds, while the game whose families were asked for was read. Its families are then ' +
      'unknown, not empty.',
    type: 'array',
    items: { type: 'string' },
  })
  unavailableSources?: string[];
}
