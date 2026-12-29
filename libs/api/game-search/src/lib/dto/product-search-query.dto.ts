import { GameType, PlatformType, ProductKind } from '@bge/database';
import { GAME_SEARCH_MAX_GATEWAY_IDS, TransformCutPast, TransformList } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ProductKindsParam, SharedSearchFieldsDto } from './shared-search-fields.dto';

/**
 * `GET /products/search` (#1574). What only games have, content type, player
 * count and play time, isn't declared, so it's refused. The lists are
 * redeclared only to split a comma-separated query string: their validators
 * stay on the base (#565). `gatewayIds` is cut below the split, which builds
 * the list and drops its blank entries (#1946).
 */
export class ProductSearchQueryDto extends SharedSearchFieldsDto {
  @ApiPropertyOptional({
    description: 'Comma-separated gateway IDs to include. Empty = all active gateways.',
    type: String,
  })
  @TransformList()
  @TransformCutPast(GAME_SEARCH_MAX_GATEWAY_IDS)
  override gatewayIds?: string[];

  @ApiPropertyOptional({
    description:
      'Comma-separated platform types. Only products on a platform of one of them are found, ' +
      'so a page can come back shorter than the limit.',
    enum: PlatformType,
    isArray: true,
  })
  @TransformList()
  override platformTypes?: PlatformType[];

  @ApiPropertyOptional({
    description:
      'Comma-separated game types to find; a product with no game type is then not found. Naming this list, even ' +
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

  @ProductKindsParam()
  productKinds?: ProductKind[];
}
