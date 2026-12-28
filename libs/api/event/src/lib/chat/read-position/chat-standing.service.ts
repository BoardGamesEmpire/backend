import type { Actor } from '@bge/actor-context';
import { AuditContextService, sessionUserId } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { Action, DatabaseService, ResourceType } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { Injectable } from '@nestjs/common';
import { decideChatAccess } from '../chat-access';
import { CHAT_FACTS_SELECT, standingAttendeesWhere, toChatFacts } from '../chat-facts';
import { chatReadRefusal, requireChatReader, requireChatUserId } from '../chat-refusals';
import type { ChatStandingDto } from './chat-standing.dto';

/**
 * The facts access is decided from, with the event's id, the attendee's read
 * position and chat mute, and the event's latest sequence. `CHAT_FACTS_SELECT`
 * itself leaves the last three out, so no other chat read loads a read position
 * (#1550) or a chat mute (#1551).
 */
const STANDING_SELECT = {
  ...CHAT_FACTS_SELECT,
  eventId: true,
  chatState: { select: { ...CHAT_FACTS_SELECT.chatState.select, chatMutedAt: true, lastReadSequence: true } },
  event: {
    select: { ...CHAT_FACTS_SELECT.event.select, chatCounter: { select: { lastSequence: true } } },
  },
} as const satisfies Prisma.EventAttendeeSelect;

/** What the reads here are made on: the plain client, or a transaction's. */
type ChatReads = Pick<Prisma.TransactionClient, 'eventAttendee' | 'eventChatMessage'>;

/** An event chat the user can read, and how far into it they are (#1550). */
export interface ReadableChat {
  /** Null for a chat not muted, as for an attendee with no chat state (#1551). */
  readonly chatMutedAt: Date | null;

  readonly eventId: string;

  /** 0 for an attendee with no chat state. */
  readonly lastReadSequence: number;

  /** 0 for an event no chat message was ever sent in, which has no counter row. */
  readonly latestSequence: number;
}

/**
 * One user's read position, unread count and chat mute in many event chats at
 * once (#1550, #1551), in two queries however many events are asked: their attendee rows,
 * then one count of what is unread. Each chat is decided by `decideChatAccess`,
 * from the facts the chat's own routes decide it from, and then by the ability,
 * as a read of the history is. So a chat the user can't read has no standing,
 * rather than one that says 0.
 *
 * A user's own messages are never in their unread count. A send moves its
 * author's read position to the number of the message it wrote (#1545), but one
 * can commit between the statements here when `db` is the plain client, so the
 * count leaves them out itself.
 */
@Injectable()
export class ChatStandingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
    private readonly auditContext: AuditContextService,
  ) {}

  /**
   * The chats `userId` can read, among the attendee rows `narrow` matches.
   *
   * The ability is the request's current one, so `userId` must be its user's.
   */
  async readableChats(
    db: ChatReads,
    userId: string,
    narrow: Prisma.EventAttendeeWhereInput,
    now: Date = new Date(),
  ): Promise<ReadableChat[]> {
    const rows = await db.eventAttendee.findMany({
      // Never one spread object: both halves may hold an `event` key, and a
      // spread would drop one of the two tests.
      where: { userId, AND: [standingAttendeesWhere(), narrow] },
      select: STANDING_SELECT,
    });

    return rows.flatMap(({ eventId, ...row }) => {
      const canRead =
        decideChatAccess(toChatFacts(row), now).canRead &&
        this.abilityService.currentActorCan(Action.read, ResourceType.EventChatMessage, { eventId });

      return canRead
        ? [
            {
              chatMutedAt: row.chatState?.chatMutedAt ?? null,
              eventId,
              lastReadSequence: row.chatState?.lastReadSequence ?? 0,
              latestSequence: row.event.chatCounter?.lastSequence ?? 0,
            },
          ]
        : [];
    });
  }

  /**
   * Where `userId` stands in each of these chats, by event id. The unread
   * messages of every chat are counted in one query, within the ceiling the
   * history is held to, so a message the user may not read is not counted. Only
   * a chat whose latest sequence is past its read position is counted at all.
   */
  async standingsOf(
    db: ChatReads,
    userId: string,
    chats: readonly ReadableChat[],
  ): Promise<ReadonlyMap<string, ChatStandingDto>> {
    const behind = chats.filter((chat) => chat.latestSequence > chat.lastReadSequence);
    const unread = new Map<string, number>();

    if (behind.length > 0) {
      const groups = await db.eventChatMessage.groupBy({
        by: ['eventId'],
        where: this.scopeComposer.compose(ResourceType.EventChatMessage, Action.read, {
          deletedAt: null,
          OR: behind.map(({ eventId, lastReadSequence }) => ({ eventId, sequence: { gt: lastReadSequence } })),
          // A `not` alone matches no null, and would drop the messages of
          // deleted accounts, which have no author.
          AND: [{ OR: [{ authorId: null }, { authorId: { not: userId } }] }],
        }),
        _count: { _all: true },
      });

      for (const { eventId, _count } of groups) {
        unread.set(eventId, _count._all);
      }
    }

    return new Map(
      chats.map(({ chatMutedAt, eventId, lastReadSequence }) => [
        eventId,
        { lastReadSequence, unreadCount: unread.get(eventId) ?? 0, chatMutedAt },
      ]),
    );
  }

  /**
   * The request's own standing in each of these events' chats. There is no
   * entry for a chat it can't read. Only a user signed in as themself takes
   * part in an event chat, so any other actor, an API key included, gets none,
   * with no query (ADR 0009).
   */
  async read(db: ChatReads, eventIds: readonly string[], now?: Date): Promise<ReadonlyMap<string, ChatStandingDto>> {
    const userId = sessionUserId(this.auditContext.getActor());

    if (userId === null || eventIds.length === 0) {
      return new Map();
    }

    const chats = await this.readableChats(db, userId, { eventId: { in: [...eventIds] } }, now);

    return this.standingsOf(db, userId, chats);
  }

  /**
   * The request's own standing in one event chat, read back on the plain client
   * after a write of it (#1550, #1551), or the refusal that now holds for one
   * who has lost the chat since they were admitted. The ability is the
   * request's current one, so `actor` must be the request's own.
   */
  async requireStanding(actor: Actor | null, eventId: string): Promise<ChatStandingDto> {
    const userId = requireChatUserId(actor);
    const chats = await this.readableChats(this.db, userId, { eventId });
    const standing = (await this.standingsOf(this.db, userId, chats)).get(eventId);

    if (standing === undefined) {
      // Throws the access read's own code. Where that still admits them, the
      // ability is what changed.
      await requireChatReader(this.db, actor, eventId);
      throw chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED');
    }

    return standing;
  }
}
