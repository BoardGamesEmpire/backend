import type { GameType, ProductGameRole, ProductKind } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';
import type { WsPlatformData } from './search-outbound.dto';
import { ResolvedGameTypeFilterDto } from './search-response.dto';

/**
 * A game a found product belongs to (#1574). A product on this server
 * names its games by `gameId`, and a DataGateway's by the game's `externalId`
 * there.
 */
export interface ProductSearchGameLink {
  externalId?: string;
  gameId?: string;
  role: ProductGameRole;
  title?: string;
}

/** A found product, on this server or at a DataGateway (#1574). */
export interface ProductSearchResult {
  averageRating?: number;

  /** Marks the row as a product, so a client can tell it from a game row. */
  entity: 'product';

  /** The product's id at the list it came from: a product's own id when it is on this server. */
  externalId: string;

  games: ProductSearchGameLink[];

  /** What the product is for, or null when it isn't classified. */
  gameType: GameType | null;

  /**
   * Whether the product is on this server, as one the reader may see. False too
   * when that couldn't be read, which the answer's `errors.local` says.
   */
  inSystem: boolean;

  kind: ProductKind;
  platform?: WsPlatformData;

  /** The product's id on this server, when {@link inSystem}. */
  productId?: string;

  sourceUrl?: string;
  subtitle?: string;

  /** Markdown, as a game result's. A product on this server has none. */
  summary?: string;

  /** The product's thumbnail. No DataGateway sends alt text for it, so the title labels it (#880). */
  thumbnailUrl?: string;

  title: string;
  yearPublished?: number;
}

/** What one list of an answer says of itself: whether it has more, and, when known, how many it holds. */
export class ProductSearchSourceDto {
  @ApiProperty({ description: 'Whether the list has products past this page. Only false says the list has ended.' })
  hasMore!: boolean;

  @ApiPropertyOptional({
    description:
      'How many products the list holds, before the server filtered any. Left out for the products on this server, and for a ' +
      'DataGateway asked through more than one of its links.',
  })
  total?: number;
}

/**
 * The answer of `GET /products/search` and `GET /products/search/for-game`
 * (#1574). `sources` names only the lists that answered: a DataGateway that
 * was rate limited, failed, unavailable or out of time is listed in `errors`,
 * `rateLimitedSources` or `unavailableSources` instead, though the rows it sent
 * are kept. A search that names no DataGateway lists none that sent nothing at
 * all, since only the coordinator knows which it asked. `errors` also names
 * `local`, when this server's products couldn't be read, whether to list them
 * or to mark a DataGateway's rows, and `coordinator`, when the search of the
 * DataGateways failed or was cut short.
 */
@ApiExtraModels(ProductSearchSourceDto)
export class ProductSearchResponseDto {
  @ApiProperty({ description: 'Correlation ID of this request' })
  correlationId!: string;

  @ApiProperty({
    description: 'Products grouped by source (gateway ID, or "local" for this server)',
    type: 'object',
    additionalProperties: { type: 'array', items: { type: 'object' } },
  })
  resultsBySource!: Record<string, ProductSearchResult[]>;

  @ApiProperty({
    description: 'Each list that answered, by source, with `hasMore` and, when known, `total`',
    type: 'object',
    additionalProperties: { $ref: getSchemaPath(ProductSearchSourceDto) },
  })
  sources!: Record<string, ProductSearchSourceDto>;

  @ApiPropertyOptional({
    description:
      'What failed, by source, each with a `message` in your language: a gateway ID; "local" when the products on ' +
      'this server could not be read, so they may be missing and `inSystem` may be false for a product that is ' +
      'here; or "coordinator" when the search of the DataGateways failed or did not finish within 15 seconds, so ' +
      'some of them may be missing from the answer.',
    type: 'object',
    additionalProperties: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  })
  errors?: Record<string, { message: I18nMessage }>;

  @ApiPropertyOptional({
    description: 'Sources that reported rate limiting',
    type: 'array',
    items: { type: 'string' },
  })
  rateLimitedSources?: string[];

  @ApiPropertyOptional({
    description:
      'Sources that were unavailable, or did not finish in time. A search that names no DataGateway does not list ' +
      'one that sent nothing at all; `errors.coordinator` then says some may be missing.',
    type: 'array',
    items: { type: 'string' },
  })
  unavailableSources?: string[];

  /** The game type lists a search ran with, the default included; only `GET /products/search` has one. */
  @ApiPropertyOptional({ type: ResolvedGameTypeFilterDto })
  filter?: ResolvedGameTypeFilterDto;
}
