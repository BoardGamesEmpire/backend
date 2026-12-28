import { AuditContextService } from '@bge/actor-context';
import { t } from '@bge/i18n';
import { Controller, Delete, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { ReadPositionResponseDto } from '../read-position/read-position-response.dto';
import { OwnChatMuteService } from './own-chat-mute.service';

/** The 403s of both routes: the history's own. */
const MAY_NOT_READ =
  'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED), or may not ' +
  'read the chat (codes EVENT_CHAT_OFF, EVENT_CHAT_READ_NOT_ALLOWED)';

/** The 404 of both routes. */
const CHAT_NOT_FOUND =
  'No such event, or the caller is not an attendee of it, or was removed from it (code EVENT_CHAT_NOT_FOUND)';

/**
 * The caller's chat mute on an event chat (#1551). `/chat/mutes` is the host
 * mute's.
 *
 * No route carries `PoliciesGuard` or a policy, and none may: `chatAccess`
 * decides, inside the service (ADR 0009). `@ApiBearerAuth` alone is
 * documented: an API key is no user signed in as themself, and `chatAccess`
 * refuses it.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@ApiParam({ name: 'eventId', type: String })
@Controller('events/:eventId/chat/chat-mute')
export class OwnChatMuteController {
  constructor(
    private readonly chatMutes: OwnChatMuteService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: 'Mute an event chat for yourself',
    description:
      'Stops the event chat’s notifications of a mention or a reply for the caller, until they unmute it. It has no ' +
      'end time, and changes nothing else: they still read and post, and the unread count still counts. Muting a ' +
      'muted chat keeps the time it was first muted. It is private: no one else is served it, and nothing is pushed ' +
      'to anyone. Anyone who reads the chat may call it, in a cancelled or archived event and under a host mute ' +
      'included.',
  })
  @ApiResponse({ status: Http.Ok, type: ReadPositionResponseDto, description: 'Where the caller now stands' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: MAY_NOT_READ })
  @ApiResponse({ status: Http.NotFound, description: CHAT_NOT_FOUND })
  @Put()
  muteChat(@Param('eventId') eventId: string) {
    return from(this.chatMutes.mute(this.auditContext.getActor(), eventId)).pipe(
      map((chat) => ({ message: t('success.event_chat.chat_muted'), chat })),
    );
  }

  @ApiOperation({
    summary: 'Unmute an event chat for yourself',
    description:
      'Lifts the caller’s chat mute, so a mention or a reply notifies them again. What was said while the chat was ' +
      'muted notifies nobody afterwards. Unmuting a chat that is not muted answers 200 and changes nothing.',
  })
  @ApiResponse({ status: Http.Ok, type: ReadPositionResponseDto, description: 'Where the caller now stands' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({ status: Http.Forbidden, description: MAY_NOT_READ })
  @ApiResponse({ status: Http.NotFound, description: CHAT_NOT_FOUND })
  @Delete()
  unmuteChat(@Param('eventId') eventId: string) {
    return from(this.chatMutes.unmute(this.auditContext.getActor(), eventId)).pipe(
      map((chat) => ({ message: t('success.event_chat.chat_unmuted'), chat })),
    );
  }
}
