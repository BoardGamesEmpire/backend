import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Controller, Get, Logger, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ProductSearchQueryDto } from './dto/product-search-query.dto';
import { ProductSearchResponseDto } from './dto/product-search-response.dto';
import { ProductsForGameQueryDto } from './dto/products-for-game-query.dto';
import { ProductSearchService } from './product-search.service';

/**
 * The product search as a request reaches it, global prefix included. Its
 * query carries what someone searches for, so it stays out of logs and traces
 * (#876).
 */
export const PRODUCT_SEARCH_PATH = '/api/products/search';

/** A game's products, whose query names what someone is looking at, withheld as {@link PRODUCT_SEARCH_PATH}'s is. */
export const PRODUCTS_FOR_GAME_PATH = '/api/products/search/for-game';

/**
 * `GET /products/search` and `GET /products/search/for-game` (#1574). The
 * module must be imported ahead of `ProductModule`, or `GET /products/:id`
 * answers them.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('products/search')
@UseGuards(PoliciesGuard)
@Controller('products/search')
export class ProductSearchController {
  private readonly logger = new Logger(ProductSearchController.name);

  constructor(private readonly productSearchService: ProductSearchService) {}

  @ApiOperation({
    summary: 'Search products on this server and at the DataGateways',
    description:
      'Finds main products by title, never versions, on this server and at the DataGateways, in one answer. ' +
      'The products on this server are the live Public ones, the acting user’s own, their friends’ that reach ' +
      'friends, their friends of friends’ that reach friends of friends, and those of users up to three ' +
      'friendship steps away that reach the extended network, by one rule for every role. Each result from a ' +
      'DataGateway says whether that product is on this server as one the actor may see, with its id if so. ' +
      'A product lists the games it links to that the actor may read. Unless asked, tabletop RPGs and trading ' +
      'card games are left out, and `filter` says which game types were. Each list that answered has an entry in ' +
      '`sources`: ask for the next page while its `hasMore` is true, since a filtered page can come back short ' +
      'or empty with more to come. An **API key** is additionally floored by its own permissions (effective ' +
      'access is key ∩ owner). Like game search, it stops after 15 seconds (#1574).',
  })
  @ApiResponse({ status: 200, type: ProductSearchResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'A field failed validation, such as a content type, player count or play time, which narrow games only, or ' +
      '`searchLanguage` is no language tag, with the code SEARCH_LANGUAGE_INVALID.',
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient permissions, or, when the products on this server are asked for, an actor kind with no user ' +
      'behind it (plugin, system, external), provisional: see #395. Also when the DataGateways are asked for ' +
      '(the default) by an actor who may not ask them, such as an anonymous user (#1076).',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Product))
  @Get()
  search(@Query() dto: ProductSearchQueryDto) {
    // Not the search text: an Admin can follow this line (#876).
    this.logger.debug(`Product search: gateways=[${dto.gatewayIds?.join(',') ?? ''}]`);
    return this.productSearchService.search(dto);
  }

  @ApiOperation({
    summary: "List a game's products at its DataGateways",
    description:
      'Name the game one of two ways: `gatewayId` and `externalId`, the DataGateway and the external ID a game ' +
      'search result gives, for a game not yet imported; or `gameId`, a game on this server, whose DataGateway ' +
      'links are each asked. The answer has the shape of `GET /products/search`, without `filter`: a game’s ' +
      'products are listed whole, tabletop RPG books included, narrowed only by publish year and `productKinds`. ' +
      'A page is 20 products unless `limit` names another, up to 100, from `offset`, for each DataGateway link: ' +
      'a game with two links on one DataGateway can get up to twice that from it, and its entry has no `total`. ' +
      'A game with no DataGateway link answers an empty result. ' +
      'Like search, it stops after 15 seconds (#1574).',
  })
  @ApiResponse({ status: 200, type: ProductSearchResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'The game was named both ways, or neither, or a field failed validation, or `searchLanguage` is no ' +
      'language tag, with the code SEARCH_LANGUAGE_INVALID.',
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({
    status: 403,
    description:
      'An actor who may not ask the DataGateways, such as an anonymous user, or, for `gameId`, a game the actor ' +
      'may not read, as `GET /games/:id` answers it.',
  })
  @ApiResponse({ status: 404, description: 'For `gameId`, no game has that id, as `GET /games/:id` answers it.' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Product))
  @Get('for-game')
  forGame(@Query() dto: ProductsForGameQueryDto) {
    // The DataGateway alone: this path's query is withheld for naming what
    // someone looks at (#876).
    this.logger.debug(`Products of a game: gatewayId=${dto.gatewayId ?? ''}`);
    return this.productSearchService.forGame(dto);
  }
}
