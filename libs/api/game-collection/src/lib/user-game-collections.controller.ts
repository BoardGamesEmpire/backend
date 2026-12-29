import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { paginated, PaginatedResponseDto } from '@bge/shared';
import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import type { Observable } from 'rxjs';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { CollectionStatsEnvelopeDto, GameCollectionDto, ListUserGameCollectionsQueryDto } from './dto';
import { GameCollectionService } from './game-collection.service';

const PaginatedGameCollectionResponse = PaginatedResponseDto(GameCollectionDto, 'collections');

/**
 * Another user's collection, addressed under that user (#514). It used to be
 * `GET /game-collections/user/:userId`, a path whose prefix promised the
 * caller's own collection.
 *
 * Its own class rather than a handler on `UserController`: that would make the
 * user lib import this one, and feature libs don't import each other.
 *
 * Must stay out of the response cache. The rows are someone else's and the
 * viewer's access to them can change without the viewer doing anything: an
 * unfriending, or the owner making an entry Private, would otherwise go unseen
 * for the cache TTL.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('game-collections')
@UseGuards(PoliciesGuard)
@Controller('users/:userId/game-collections')
export class UserGameCollectionsController {
  constructor(private readonly gameCollectionService: GameCollectionService) {}

  @ApiOperation({
    summary: "List another user's visible collection",
    description:
      'The entries the caller may see. A signed-in viewer sees what the owner shares with a household they ' +
      'share (whatever its reach, unless the owner excluded it), what reaches the owner\u2019s friends when ' +
      'they are one, and what is `Public`. An anonymous (guest) session sees `Public` entries only. While the ' +
      'owner’s profile is closed to you the page is empty, whatever you share with them, and staff get the same ' +
      '(#1909). A session is required.',
  })
  @ApiParam({ name: 'userId', type: String })
  @ApiResponse({ status: Http.Ok, type: PaginatedGameCollectionResponse })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.GameCollection))
  @Get()
  getUserCollection(@Param('userId') userId: string, @Query() query: ListUserGameCollectionsQueryDto) {
    return from(this.gameCollectionService.listForUser(userId, query)).pipe(
      map((page) => paginated('collections', page, query, ResourceType.GameCollection)),
    );
  }

  @ApiOperation({
    summary: "Count another user's visible games and expansions",
    description:
      'How many games and expansions the entries `GET /users/:userId/game-collections` lists for you come to, so ' +
      'two viewers can get different numbers. A game owned on several platforms counts once. A user who shows ' +
      'you none, whose profile is closed to you, or an id that names no user, gives zeros, not an error (#1910).',
  })
  @ApiParam({ name: 'userId', type: String })
  @ApiResponse({ status: Http.Ok, type: CollectionStatsEnvelopeDto })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.GameCollection))
  @Get('stats')
  getUserCollectionStats(@Param('userId') userId: string): Observable<CollectionStatsEnvelopeDto> {
    return from(this.gameCollectionService.statsForUser(userId)).pipe(map((stats) => ({ stats })));
  }
}
