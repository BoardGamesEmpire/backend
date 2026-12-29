import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Controller, Get, Logger, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ExpansionsQueryDto } from './dto/expansions-query.dto';
import { FamiliesQueryDto } from './dto/families-query.dto';
import { FamiliesResponseDto } from './dto/families-response.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { GameSearchResponseDto, SearchResponseDto } from './dto/search-response.dto';
import { GameSearchService } from './game-search.service';

/**
 * The game search as a request reaches it, global prefix included. Its query
 * carries what someone searches for, so it stays out of logs and traces (#876).
 */
export const GAME_SEARCH_PATH = '/api/games/search';

/** A game's expansions, whose query names what someone is looking at, withheld as {@link GAME_SEARCH_PATH}'s is. */
export const GAME_EXPANSIONS_PATH = '/api/games/search/expansions';

/** A game's families, withheld as {@link GAME_EXPANSIONS_PATH} is. */
export const GAME_FAMILIES_PATH = '/api/games/search/families';

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('games/search')
@UseGuards(PoliciesGuard)
@Controller('games/search')
export class GameSearchController {
  private readonly logger = new Logger(GameSearchController.name);

  constructor(private readonly gameSearchService: GameSearchService) {}

  @ApiOperation({
    summary: 'Search games across local DB and external gateways',
    description:
      'REST fallback for the WebSocket search:start flow. ' +
      'Collects all results from local DB and coordinator unary gRPC into a single response. ' +
      'The local half matches titles within the set `GET /games` lists: the live Public games, the acting ' +
      'user’s own, their friends’ that reach friends, their friends of friends’ that reach friends of ' +
      'friends, those of users up to three friendship steps away that reach the extended network, and ' +
      'the games shared with them or with a household they belong to once the share is in ' +
      'effect, by one rule for every role. ' +
      '**Breaking change (#513).** Owner/Admin/Moderator ' +
      'previously also found every private game on the server; one they can read is still readable at ' +
      '`GET /games/:id`. An **API key** is additionally floored by its own permissions (effective access is ' +
      'key ∩ owner).',
  })
  @ApiResponse({ status: 200, type: GameSearchResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'A field failed validation, or `searchLanguage` is no language tag, with the code SEARCH_LANGUAGE_INVALID.',
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient permissions, or, when the local half is asked for, an actor kind with no games of its ' +
      'own (plugin, system, external) — new with #513, and provisional: see #395. Also when the ' +
      'DataGateways are asked for (the default) by an actor who may not ask them, such as an anonymous user ' +
      '(#1076).',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  @Get()
  search(@Query() dto: SearchQueryDto) {
    // Not the search text: an Admin can follow this line (#876).
    this.logger.debug(`REST search: gateways=[${dto.gatewayIds?.join(',') ?? ''}]`);
    return this.gameSearchService.search(dto);
  }

  @ApiOperation({
    summary: "List a base game's expansions at its DataGateways",
    description:
      'Name the base game one of two ways: `gatewayId` and `externalId`, the DataGateway and the external ID ' +
      'a game search result gives, for a game not yet imported; or `gameId`, a game on this server, whose ' +
      'DataGateway links are each asked. The answer has the shape of `GET /games/search`: rows grouped by ' +
      'DataGateway, each saying whether the expansion is already in the game catalog, with its game id if so, ' +
      'and `errors`, `rateLimitedSources` and `unavailableSources` for the DataGateways that could not answer. ' +
      'A game with no DataGateway link answers an empty result. Like search, it stops after 15 seconds (#1067).',
  })
  @ApiResponse({ status: 200, type: SearchResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'The base game was named both ways, or neither, or a field failed validation, such as an external ID ' +
      'longer than 128 characters, or `searchLanguage` is no language tag, with the code SEARCH_LANGUAGE_INVALID.',
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({
    status: 403,
    description:
      'An actor who may not ask the DataGateways, such as an anonymous user, or, for `gameId`, a game the actor ' +
      'may not read, as `GET /games/:id` answers it.',
  })
  @ApiResponse({ status: 404, description: 'For `gameId`, no game has that id, as `GET /games/:id` answers it.' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  @Get('expansions')
  expansions(@Query() dto: ExpansionsQueryDto) {
    // The DataGateway alone: this path's query is withheld for naming what
    // someone looks at (#876).
    this.logger.debug(`REST expansions: gatewayId=${dto.gatewayId ?? ''}`);
    return this.gameSearchService.fetchExpansions(dto);
  }

  @ApiOperation({
    summary: "List the games in a DataGateway game's families",
    description:
      'Name the families one of two ways, both at the DataGateway `gatewayId` names: `externalId`, the external ' +
      "ID a game search result gives, to list the first page of each of that game's families; or " +
      '`familyExternalId`, the external ID an earlier answer gives a family, to page through that family alone. ' +
      'A page is 20 games unless `limit` names another, up to 50, from `offset`, 0 unless given. ' +
      'Each family is a series or a universe, and the families come in the order the DataGateway lists them. ' +
      "Each entry of `families` has the shape of a `GET /games/search` answer for that family's page: rows " +
      'grouped by DataGateway, each saying whether the game is already in the game catalog, with its game id if ' +
      'so, and `errors`, `rateLimitedSources` and `unavailableSources` when the DataGateway could not answer for ' +
      'that family. Each has `family`, with `name` and `kind` when the families were read from a game, and ' +
      '`total`, when the DataGateway says how many games the family has, and `hasMore`, unless the page failed. ' +
      '**Only `hasMore: false` ends a family**; while it is true, ask for the next page at `offset + limit`. ' +
      'A page can hold fewer rows than `limit`, or none, while more remain: the game named by `externalId` is ' +
      "left out of its own families' rows without changing `total`, and BoardGameGeek's `total` counts a " +
      "family's accessories, which it never lists. When the game itself could not be read, `families` is empty " +
      'and the top-level `errors`, ' +
      '`rateLimitedSources` or `unavailableSources` names the DataGateway: its families are then unknown, not ' +
      'none. `unavailableSources` names one that is unknown, disabled, not allowed to fetch games or not ' +
      'reachable, and `errors` one that failed once asked. Like search, it stops after 15 seconds, reading the game included: a family still being listed ' +
      'then is unavailable on its entry, keeping the rows it sent (#1450).',
  })
  @ApiResponse({ status: 200, type: FamiliesResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'The families were named both ways, or neither, or a field failed validation, such as an external ID ' +
      'longer than 128 characters, a `limit` outside 1 to 50, or an `offset` outside 0 to 100000, or ' +
      '`searchLanguage` is no language tag, with the code SEARCH_LANGUAGE_INVALID.',
  })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({
    status: 403,
    description:
      'An actor who may not ask the DataGateways, such as an anonymous user or an API key without that permission.',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  @Get('families')
  families(@Query() dto: FamiliesQueryDto) {
    // Never the game or family, as for expansions (#876).
    this.logger.debug(`REST families: gatewayId=${dto.gatewayId} limit=${dto.pageSize} offset=${dto.offset}`);
    return this.gameSearchService.fetchFamilies(dto);
  }
}
