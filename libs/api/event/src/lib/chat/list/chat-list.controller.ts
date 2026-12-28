import { AuditContextService } from '@bge/actor-context';
import { ResourceType } from '@bge/database';
import { paginated, PaginatedResponseDto } from '@bge/shared';
import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { ChatListService } from './chat-list.service';
import { EventChatDto } from './event-chat.dto';
import { ListEventChatsQueryDto } from './list-event-chats.query.dto';

/**
 * The event chats the caller takes part in (#1874).
 *
 * The route carries no `PoliciesGuard` and no policy, and none may be added:
 * `decideChatAccess` decides each chat, inside the service (ADR 0009).
 * `@ApiBearerAuth` alone is documented: an API key is no user signed in as
 * themself, and is refused.
 */
@ApiBearerAuth()
@ApiTags('event-chat')
@Controller('event-chats')
export class ChatListController {
  constructor(
    private readonly chats: ChatListService,
    private readonly auditContext: AuditContextService,
  ) {}

  @ApiOperation({
    summary: 'List the event chats the caller takes part in',
    description:
      'The chats the caller can read, of events they attend and may read, the one with the latest chat message ' +
      'first, then by event id descending. A chat no message was ever sent in is left out. One whose messages were all deleted is ' +
      'listed, and so is a cancelled event’s. An archived event’s is listed only with `?includeArchived=true`. A ' +
      'chat the caller can’t read, one turned off or one their RSVP may not read included, is left out of the list ' +
      'and of `total`. Hosts, co-hosts and event moderators read the chat whatever `chatReadAccess` is, and while it ' +
      'is turned off, so it stays in their list. Each entry carries when the latest message was sent, no text, and ' +
      'the caller’s read position, unread count and chat mute. Editing, deleting or reacting to a message does not move a chat ' +
      'up. Nothing is pushed when the list changes. Paginated: `?page=` (1-based) and `?limit=`, with a `pagination` ' +
      'envelope.',
  })
  @ApiResponse({ status: Http.Ok, type: PaginatedResponseDto(EventChatDto, 'chats') })
  @ApiResponse({ status: Http.BadRequest, description: 'Invalid query' })
  @ApiResponse({ status: Http.Unauthorized, description: 'Authentication required' })
  @ApiResponse({
    status: Http.Forbidden,
    description: 'The caller is not a user signed in as themself, an API key included (code EVENT_CHAT_USER_REQUIRED)',
  })
  @Get()
  listEventChats(@Query() query: ListEventChatsQueryDto) {
    return from(this.chats.list(this.auditContext.getActor(), query)).pipe(
      map((page) => paginated('chats', page, query, ResourceType.Event)),
    );
  }
}
