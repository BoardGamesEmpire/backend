import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { UserAndIpThrottle } from '@bge/throttling';
import { Body, Controller, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { ReadPositionResponseDto } from './read-position-response.dto';
import { ReadPositionService } from './read-position.service';
import { SetReadPositionDto } from './set-read-position.dto';

/** A client marks as read as messages arrive, so the limit leaves room for a lively chat. */
const READ_POSITION_USER_THROTTLE_LIMIT = 60;

/** Higher than the per-user limit, for the attendees who share one address. */
const READ_POSITION_IP_THROTTLE_LIMIT = 600;

const READ_POSITION_THROTTLE_TTL_MS = 60_000;

/**
 * The caller's read position in an event chat (#1550).
 *
 * The route carries no `PoliciesGuard` and no policy, and none may be added:
 * `chatAccess` decides, inside the service (ADR 0009). `@ApiBearerAuth` alone
 * is documented: an API key is no user signed in as themself, and `chatAccess`
 * refuses it.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/chat/read-position')
export class ReadPositionController {
  constructor(
    private readonly positions: ReadPositionService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: 'Mark an event chat as read',
    description:
      'Raises the caller’s read position to `sequence`, or to the latest chat message’s where that is lower. It ' +
      'never moves back, so requests that arrive out of order leave the higher number. The position is private: no ' +
      'one else is served it, and nothing is pushed to anyone. Anyone who reads the chat may call it, in a ' +
      'cancelled or archived event and under a host mute included. The caller’s unread notifications of the chat ' +
      'messages up to there are marked read, so refetch the unread count. One of a mention edited into a message ' +
      'they had read stays unread.',
  })
  @ApiResponse({ status: Http.Ok, type: ReadPositionResponseDto, description: 'Where the caller now stands' })
  @ApiResponse({ status: Http.BadRequest, description: 'Invalid body' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED), or may ' +
      'not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED)',
  })
  @ApiResponse({
    status: Http.NotFound,
    description:
      'No such event, or the caller is not an attendee of it, or was removed from it (code EVENT_CHAT_NOT_FOUND)',
  })
  @ApiResponse({ status: Http.TooManyRequests, description: 'Too many requests' })
  @UserAndIpThrottle({
    userLimit: READ_POSITION_USER_THROTTLE_LIMIT,
    ipLimit: READ_POSITION_IP_THROTTLE_LIMIT,
    ttlMs: READ_POSITION_THROTTLE_TTL_MS,
  })
  @Put()
  setReadPosition(@Param('eventId') eventId: string, @Body() dto: SetReadPositionDto) {
    return from(this.positions.raise(this.auditContext.getActor(), eventId, dto.sequence)).pipe(
      map((chat) => ({ message: t('success.event_chat.read_position_set'), chat })),
    );
  }
}
