import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { Body, Controller, Delete, Get, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { ChatMuteService } from './chat-mute.service';
import { ChatMuteResponseDto, ChatMutesDto, ChatUnmuteResponseDto } from './dto/chat-mute.dto';
import { MuteAttendeeDto } from './dto/mute-attendee.dto';

/** The 403 every route answers an actor who takes part in no event chat. */
const USER_REQUIRED =
  'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED)';

/** The 403s of every route: the chat's own, and the caller not moderating it. */
const DOES_NOT_MODERATE = `${USER_REQUIRED}; the caller may not read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED); or does not moderate it (code EVENT_CHAT_MUTE_NOT_ALLOWED), as a participant and an event organizer do not`;

/** The 404 every route answers a caller with no event chat to find. */
const CHAT_NOT_FOUND =
  'No such event, or the caller is not an attendee of it, or was removed from it (code EVENT_CHAT_NOT_FOUND)';

/** The 404 of a route that names an attendee. */
const CHAT_OR_ATTENDEE_NOT_FOUND = `${CHAT_NOT_FOUND}; or the attendee is not on this event, was removed from it, or is a guest with no account (code EVENT_CHAT_ATTENDEE_NOT_FOUND)`;

/** The 409 of a route that names an attendee. */
const NOT_MUTABLE =
  'The attendee moderates the chat, as a host, co-host or event moderator does, the caller included (code EVENT_CHAT_ATTENDEE_NOT_MUTABLE)';

/**
 * The event chat's host mutes (#1552): a host, co-host or event moderator
 * stopping an attendee from posting, and lifting it.
 *
 * No route carries `PoliciesGuard` or a policy, and none may: `chatAccess`
 * decides who moderates, inside the service, and a route-level check could only
 * refuse, with an uncoded 403, someone it would admit or refuse with its own
 * code (ADR 0009). `@ApiBearerAuth` alone is documented: an API key is no user
 * signed in as themself, and `chatAccess` refuses it.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/chat/mutes')
export class ChatMuteController {
  constructor(
    private readonly mutes: ChatMuteService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: 'List the host mutes of an event chat',
    description:
      'The attendees under a host mute that holds now, newest first, each with when it was set, when it ends (`null` ' +
      'while it holds until it is lifted) and the attendee as the chat names a user. A host mute that has ended, one ' +
      'on an attendee a host has removed and one on an attendee whose event role now holds the grant to delete any ' +
      'chat message are left out, since lifting a host mute from someone who moderates answers 409. The list is not paged: an event’s attendees bound it. Only a ' +
      'host, co-host or event moderator may read it, and it works with the chat off and in a cancelled or archived event.',
  })
  @ApiResponse({ status: Http.Ok, type: ChatMutesDto, description: 'The host mutes that hold now' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: DOES_NOT_MODERATE })
  @ApiResponse({ status: Http.NotFound, description: CHAT_NOT_FOUND })
  @Get()
  getMutes(@Param('eventId') eventId: string) {
    return from(this.mutes.list(this.auditContext.getActor(), eventId)).pipe(map((mutes) => ({ mutes })));
  }

  @ApiOperation({
    summary: 'Put an attendee under a host mute',
    description:
      'Stops the attendee from posting in the event chat, and from editing their own messages, until `until` or until ' +
      'a host lifts it. They still read the chat, and still delete their own messages. Only a host, co-host or event ' +
      'moderator may, and never on one who is such themself. Putting a host mute on someone who is under one, with the ' +
      'same `until`, changes nothing; with another, it changes the end and keeps when it was set. A host mute that has ' +
      'ended is no host mute, so setting one anew starts it again. It works with the chat off and in a cancelled or ' +
      'archived event. An attendee under one can’t add a reaction, and can remove their own. Their typing signal ' +
      'in the chat is refused too (code EVENT_CHAT_MUTED).',
  })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, type: ChatMuteResponseDto, description: 'The host mute, as it stands' })
  @ApiResponse({
    status: Http.BadRequest,
    description: 'Invalid body, or an end that is not ahead (code EVENT_CHAT_MUTE_END_PAST)',
  })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: DOES_NOT_MODERATE })
  @ApiResponse({ status: Http.NotFound, description: CHAT_OR_ATTENDEE_NOT_FOUND })
  @ApiResponse({ status: Http.Conflict, description: NOT_MUTABLE })
  @Put(':attendeeId')
  muteAttendee(
    @Param('eventId') eventId: string,
    @Param('attendeeId') attendeeId: string,
    @Body() dto: MuteAttendeeDto,
  ) {
    return from(this.mutes.mute(this.auditContext.getActor(), eventId, attendeeId, dto)).pipe(
      map((mute) => ({ message: t('success.event_chat.muted'), mute })),
    );
  }

  @ApiOperation({
    summary: 'Lift an attendee’s host mute',
    description:
      'Lets the attendee post in the event chat again. Lifting a host mute that is not there, or that has ended, ' +
      'answers 200 and changes nothing. Only a host, co-host or event moderator may. It works with the chat off and in ' +
      'a cancelled or archived event.',
  })
  @ApiParam({ name: 'attendeeId', type: String })
  @ApiResponse({ status: Http.Ok, type: ChatUnmuteResponseDto, description: 'The host mute is not there' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: DOES_NOT_MODERATE })
  @ApiResponse({ status: Http.NotFound, description: CHAT_OR_ATTENDEE_NOT_FOUND })
  @ApiResponse({ status: Http.Conflict, description: NOT_MUTABLE })
  @Delete(':attendeeId')
  unmuteAttendee(@Param('eventId') eventId: string, @Param('attendeeId') attendeeId: string) {
    return from(this.mutes.unmute(this.auditContext.getActor(), eventId, attendeeId)).pipe(
      map(() => ({ message: t('success.event_chat.unmuted') })),
    );
  }
}
