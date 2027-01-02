import { Action, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { assertListScopeComposed, paginated, PaginatedResponseDto, RandomSampleQueryDto } from '@bge/shared';
import { Body, Controller, Delete, Get, Logger, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import {
  CreateGameDto,
  GameListItemDto,
  GameResponseDto,
  ListGamesQueryDto,
  RandomGamesResponseDto,
  UpdateGameDto,
} from './dto';
import { GameService } from './game.service';

const PaginatedGamesResponse = PaginatedResponseDto(GameListItemDto, 'games');

@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('games')
@UseGuards(PoliciesGuard)
@Controller('games')
export class GameController {
  private readonly logger = new Logger(GameController.name);

  constructor(private readonly gameService: GameService) {}

  @ApiOperation({
    summary: 'List games',
    description:
      'The live Public games, the acting user’s own whatever their reach, their friends’ that reach ' +
      'friends, their friends of friends’ that reach friends of friends, those of users up to three ' +
      'friendship steps away that reach the extended network (#497), and the games shared with them or ' +
      'with a household they belong to once the share is in effect — one rule for every role, ' +
      'and the set the local half of `GET /games/search` searches. Soft-deleted games are excluded. ' +
      '**Breaking change (#513).** Owner/Admin/Moderator previously also received every private game on the ' +
      'server, with `pagination.total` counting them. A private game they can read is still readable at ' +
      '`GET /games/:id`. An **API key** is additionally floored by its own permissions (effective access is ' +
      'key ∩ owner). Alphabetical by title, or with `?sort=newest` the games most recently added to the game ' +
      'catalog first. Either order ends in the game id, so a repeated request answers the same page while the ' +
      'list is unchanged. Pages are offsets: a game added or removed between two requests shifts the pages after ' +
      'it, and under `?sort=newest` an added game lands on page 1. Paginated: `?page=` (1-based) and `?limit=`, ' +
      'with a `pagination` envelope carrying `total`, `totalPages` and `hasMore`; `total` counts the same set. ' +
      'See #230. Each row’s `baseGames` names, for an expansion, the base games it attaches to that this list ' +
      'also contains, each with the add-on’s `isStandalone`; empty for any other game. The server does not group ' +
      'expansions with their base games; see #1069.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedGamesResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, or an actor kind with no games of its own (plugin, system, external) ' +
      '— new with #513, and provisional: see #395',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  @Get()
  getGames(@Query() query: ListGamesQueryDto) {
    return from(this.gameService.getGames(query)).pipe(
      map((page) => paginated('games', page, query, ResourceType.Game)),
    );
  }

  @ApiOperation({
    summary: 'Random games',
    description:
      'Up to `size` games picked uniformly at random from the games `GET /games` lists for the caller, in ' +
      'random order. Each is the game summary: id, title, thumbnail, description. Ask again for a different ' +
      'sample; responses are never cached. `size` is 1–50 and defaults to 10. See #961.',
  })
  @ApiResponse({ status: Http.Ok, type: RandomGamesResponseDto })
  @ApiResponse({ status: Http.BadRequest, description: '`size` is not a whole number from 1 to 50' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'Insufficient permissions, or an actor kind with no games of its own (plugin, system, external) ' +
      '— provisional: see #395',
  })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  // Above `GET :id`: routes match in the order they are declared, so below
  // it `random` would reach `getGameById` as an id.
  @Get('random')
  getRandomGames(@Query() query: RandomSampleQueryDto) {
    return from(this.gameService.getRandomGames(query)).pipe(
      map((games) => {
        assertListScopeComposed('games', ResourceType.Game);

        return { games };
      }),
    );
  }

  @ApiOperation({
    summary: 'Get a game',
    description:
      'A game the actor may read, with its `platformGames`: the ids `POST /game-collections` takes, in platform ' +
      'name order. The list is empty when the game has no platform or the actor may not read its platform games, ' +
      'such as an API key with no `read:platform_game`. See #791. `expansions` lists the game’s expansions the ' +
      'actor may read; `baseGames` lists, for an expansion, the base games it attaches to that the actor may ' +
      'read. Both are in title order. Each add-on link in either list carries the add-on’s `isStandalone` and ' +
      '`platformIds`: the platforms where both games have a platform game the actor may read, in platform name ' +
      'order. It is empty when there are none, so an API key with no `read:platform_game` gets empty lists. See ' +
      '#1069 and #1391. `worksWith` lists the games this game is played together with, `contents` the games it ' +
      'contains, such as the games in a bundle, and `bundles` the bundles it is part of. Each link holds when ' +
      'either game’s DataGateway link names the other on the same DataGateway. These lists hold only games the ' +
      'actor may read, in title order, and each entry carries the linked game’s `isStandalone` and the same ' +
      '`platformIds`. See #1392 and #1394.',
  })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: Http.Ok, type: GameResponseDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.NotFound, description: 'Game not found' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Game))
  @Get(':id')
  getGameById(@Param('id') id: string) {
    return from(this.gameService.getGame(id)).pipe(map((game) => ({ game })));
  }

  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.Game))
  @Post()
  createGame(@Body() createGameDto: CreateGameDto) {
    return from(this.gameService.createGame(createGameDto)).pipe(
      // The service creates the game and evicts the creator's permission graph.
      tap((game) => this.logger.log(`Game with ID ${game.id} created by user ${game.createdById}`)),
      map((game) => ({ game, message: t('success.game.created') })),
    );
  }

  @ApiResponse({ status: Http.BadRequest, description: 'Empty patch, or an imported game made anything but public' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.update, ResourceType.Game))
  @Patch(':id')
  updateGame(@Param('id') id: string, @Body() updateGameDto: UpdateGameDto) {
    return from(this.gameService.updateGame(id, updateGameDto)).pipe(
      // The service updates the game and evicts the updater's permission graph.
      tap((game) => this.logger.log(`Game with ID ${game.id} updated by user ${game.updatedById}`)),
      map((game) => ({ game, message: t('success.game.updated') })),
    );
  }

  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @ApiResponse({ status: Http.Conflict, description: 'Another record, such as a play, uses the game (`GAME_IN_USE`)' })
  @CheckPolicies((ability) => ability.can(Action.delete, ResourceType.Game))
  @Delete(':id')
  deleteGame(@Param('id') id: string) {
    return from(this.gameService.deleteGame(id)).pipe(
      tap(() => this.logger.log(`Game with ID ${id} deleted`)),
      map((game) => ({ message: t('success.game.deleted'), game })),
    );
  }
}
