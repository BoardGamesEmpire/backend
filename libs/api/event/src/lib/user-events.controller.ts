import { Action, ResourceType } from '@bge/database';
import { CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { ApiPaginatedEnvelope, DefaultPaginationQueryDto, paginated } from '@bge/shared';
import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { EventService } from './event.service';
import {
  ATTENDANCE_CHAT_DESCRIPTION,
  EVENT_LIVE_STATUS_DESCRIPTION,
  LIST_ROW_PARTS_DESCRIPTION,
  OCCURRENCE_LIVE_DESCRIPTION,
} from './occurrence/constants/occurrence-descriptions.constant';

/**
 * Another user's upcoming events, addressed under that user (#485), the way
 * their lists (#1241) and their collection (#514) are.
 *
 * Its own class rather than a handler on `UserController`: that would make the
 * user lib import this one, and feature libs don't import each other.
 *
 * No liveness guard: an unknown user gets an empty page, as a user who shows
 * the actor nothing does, so the route says nothing about whether a user
 * exists.
 *
 * Must stay out of the response cache. The rows depend on the actor's access
 * and the events' dates, either of which can change without the actor doing
 * anything, and would otherwise go unseen for the cache TTL.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('events')
@UseGuards(PoliciesGuard)
@Controller('users/:userId/events')
export class UserEventsController {
  constructor(private readonly eventService: EventService) {}

  @ApiOperation({
    summary: "List another user's upcoming events",
    description:
      'The upcoming events the user created that you may read: not cancelled, archived or deleted, with a ' +
      'confirmed date that hasn’t ended, soonest first, then by id. Events the user only attends are left out, ' +
      'and so are events still choosing a date and past events. A user who shows you none, or an id that names ' +
      'no user, gives an empty list, which says nothing about what else they have. So does a user whose profile ' +
      'is closed to you, whatever you share with them, and staff get the same (#1909). Each row is a `GET /events` ' +
      'row. Its `attendance` is yours, not the user’s: `null` when you don’t attend or were removed, or when ' +
      'you don’t have permission to read attendees, so `null` alone doesn’t mean you can join. Paginated: ' +
      `\`?page=\` (1-based) and \`?limit=\`, with a \`pagination\` envelope. ${LIST_ROW_PARTS_DESCRIPTION} ${ATTENDANCE_CHAT_DESCRIPTION} ${OCCURRENCE_LIVE_DESCRIPTION} ${EVENT_LIVE_STATUS_DESCRIPTION}`,
  })
  @ApiParam({ name: 'userId', type: String, description: 'The user whose events to list' })
  @ApiPaginatedEnvelope('events')
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: 'Insufficient permissions' })
  @CheckPolicies((ability) => ability.can(Action.read, ResourceType.Event))
  @Get()
  getUserEvents(@Param('userId') userId: string, @Query() query: DefaultPaginationQueryDto) {
    return from(this.eventService.getUserEvents(userId, query)).pipe(
      map((page) => paginated('events', page, query, ResourceType.Event)),
    );
  }
}
