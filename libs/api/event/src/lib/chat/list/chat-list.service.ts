import type { Actor } from '@bge/actor-context';
import { Action, DatabaseService, Prisma, ResourceType } from '@bge/database';
import { ScopeComposer } from '@bge/permissions';
import type { PaginatedRows } from '@bge/shared';
import { Injectable } from '@nestjs/common';
import { requireChatUserId } from '../chat-refusals';
import type { ReadableChat } from '../read-position/chat-standing.service';
import { ChatStandingService } from '../read-position/chat-standing.service';
import type { EventChatDto } from './event-chat.dto';
import type { ListEventChatsQueryDto } from './list-event-chats.query.dto';

/** An event's columns as the list serves them. */
const LISTED_EVENT_SELECT = {
  archivedAt: true,
  cancelledAt: true,
  id: true,
  image: true,
  title: true,
} as const satisfies Prisma.EventSelect;

/** A readable chat, with when its latest chat message was sent. */
interface DatedChat {
  readonly chat: ReadableChat;
  readonly lastMessageAt: Date;
}

/**
 * Latest message first, then event id descending, so two sent in one
 * millisecond still page in one order. The ids are compared by code unit: a
 * locale's collation would order them by the locale the server runs in.
 */
const latestFirst = (a: DatedChat, b: DatedChat): number =>
  b.lastMessageAt.getTime() - a.lastMessageAt.getTime() ||
  (b.chat.eventId < a.chat.eventId ? -1 : b.chat.eventId > a.chat.eventId ? 1 : 0);

/** The event chats a user takes part in, the latest message first (#1874). */
@Injectable()
export class ChatListService {
  constructor(
    private readonly db: DatabaseService,
    private readonly scopeComposer: ScopeComposer,
    private readonly standings: ChatStandingService,
  ) {}

  /**
   * One page of the event chats the caller can read, among the events they
   * attend and may read, latest chat message first. A chat no message was ever
   * sent in is left out, and so is an archived event's unless the query asks
   * for it. An actor that isn't a user signed in as themself is refused before
   * anything is read (ADR 0009).
   *
   * It is sorted and paged here, not in SQL, so it reads every event with a
   * chat that the user attends, which their attendance bounds. Access is
   * decided by one function, `decideChatAccess`, and a second copy of it as a
   * `where` could disagree. Deciding every chat before the page is cut also
   * keeps `total` to the chats the caller can open.
   *
   * Every read shares one REPEATABLE READ snapshot, so the order, the counts
   * and `total` describe one moment.
   */
  async list(actor: Actor | null, query: ListEventChatsQueryDto): Promise<PaginatedRows<EventChatDto>> {
    const userId = requireChatUserId(actor);

    return this.db.$transaction(
      async (tx) => {
        // A counter row exists only once a message was sent. The ceiling sits
        // in the read's top-level `where`, never in an `include` (#559).
        const withAChat = this.scopeComposer.compose(ResourceType.Event, Action.read, {
          chatCounter: { isNot: null },
          ...(query.includeArchived ? {} : { archivedAt: null }),
        });
        const chats = await this.standings.readableChats(tx, userId, { event: { is: withAChat } });

        if (chats.length === 0) {
          return { rows: [], total: 0 };
        }

        const dated = await this.dated(tx, chats);
        const page = dated.sort(latestFirst).slice(query.skip, query.skip + query.pageSize);

        if (page.length === 0) {
          return { rows: [], total: dated.length };
        }

        const standings = await this.standings.standingsOf(
          tx,
          userId,
          page.map(({ chat }) => chat),
        );
        const events = await tx.event.findMany({
          where: { id: { in: page.map(({ chat }) => chat.eventId) } },
          select: LISTED_EVENT_SELECT,
        });
        // `id: { in }` answers in its own order, so the page's order is kept here.
        const byId = new Map(events.map((event) => [event.id, event]));

        // The snapshot holds every event the page names, and a standing for each.
        const rows = page.flatMap(({ chat: { eventId }, lastMessageAt }) => {
          const event = byId.get(eventId);
          const chat = standings.get(eventId);

          return event && chat ? [{ event, lastMessageAt, chat }] : [];
        });

        return { rows, total: dated.length };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Each chat with when its latest chat message was sent, found by the number
   * the chat's counter holds. Only the time is read, never the text, and under
   * no ability ceiling: one would drop a whole chat over one message denied to
   * the reader.
   *
   * A send commits its number and its message together, so the snapshot finds
   * every chat's row. A chat without one has no time to sort by, and is left
   * out.
   */
  private async dated(tx: Prisma.TransactionClient, chats: readonly ReadableChat[]): Promise<DatedChat[]> {
    const messages = await tx.eventChatMessage.findMany({
      where: { OR: chats.map(({ eventId, latestSequence }) => ({ eventId, sequence: latestSequence })) },
      select: { createdAt: true, eventId: true },
    });
    const sentAt = new Map(messages.map(({ eventId, createdAt }) => [eventId, createdAt]));

    return chats.flatMap((chat) => {
      const lastMessageAt = sentAt.get(chat.eventId);

      return lastMessageAt ? [{ chat, lastMessageAt }] : [];
    });
  }
}
