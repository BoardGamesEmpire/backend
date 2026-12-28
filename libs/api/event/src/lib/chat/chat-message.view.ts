import type { Prisma } from '@bge/database';
import { ATTENDEE_USER_AND_ROLE_INCLUDE } from '../constants/attendee-user-and-role.constant';
import type {
  ChatAuthorDto,
  ChatMentionDto,
  ChatMessageDto,
  ChatOccurrenceTagDto,
  ChatReactionDto,
  ChatReplyToDto,
} from './dto/chat-message.dto';

/**
 * A user as an event chat names them (#1545): by username, display name and
 * avatar, which show with a user wherever they appear. It is the select an
 * event's attendee list reads its users with, not a second spelling of it, so
 * the chat and the list can't come to name the same people differently.
 */
export const CHAT_USER_SELECT = ATTENDEE_USER_AND_ROLE_INCLUDE.user.select;

/**
 * What a chat message's view reads (#1545). It is a select, so a column added
 * to the model is served only once it is named here, to every reader of the
 * event chat.
 *
 * It names no relation of the event's, so a message can't carry the event or
 * its attendees out with it. A reaction is read by its emoji and its user's id
 * alone, oldest first (#1548). Prisma reads the reactions in a statement after
 * the message's own, so an answer read while one changes can hold reactions
 * newer than its `revision`, never older, and the change's own frame, at the
 * higher revision, follows it. The occurrence tag is read from the message's
 * own columns, as it was when the message was sent, never from the occurrence.
 */
export const CHAT_MESSAGE_SELECT = {
  id: true,
  eventId: true,
  sequence: true,
  revision: true,
  body: true,
  mentionedUserIds: true,
  clientRequestId: true,
  occurrenceId: true,
  occurrenceTagged: true,
  occurrenceLabel: true,
  occurrenceStartDate: true,
  createdAt: true,
  editedAt: true,
  deletedAt: true,

  author: { select: CHAT_USER_SELECT },

  reactions: {
    select: { emoji: true, userId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },

  replyTo: {
    select: {
      id: true,
      sequence: true,
      revision: true,
      body: true,
      deletedAt: true,
      author: { select: CHAT_USER_SELECT },
    },
  },
} as const satisfies Prisma.EventChatMessageSelect;

/** A chat message as {@link CHAT_MESSAGE_SELECT} reads it. */
export type ChatMessageRow = Prisma.EventChatMessageGetPayload<{ select: typeof CHAT_MESSAGE_SELECT }>;

/** A user as {@link CHAT_USER_SELECT} reads them. */
export type ChatUserRow = Prisma.UserGetPayload<{ select: typeof CHAT_USER_SELECT }>;

/** What the names of a page's mentions are read from: an attendee's user, by the names to show. */
const MENTIONED_ATTENDEE_SELECT = {
  user: { select: { id: true, username: true, profile: { select: { displayName: true } } } },
} as const satisfies Prisma.EventAttendeeSelect;

/**
 * Chat messages as every reader of their event chat is served them (#1545),
 * in the order given. Nothing here depends on who reads: it takes no actor
 * and reads nobody's access, so one answer serves a page of history and
 * everyone a new message is announced to. Who may read the messages is for
 * the caller to have settled first.
 *
 * A deleted message, and a deleted message replied to, carry no text. The
 * delete erases it, and a row that still held some would serve none here. A
 * deleted message likewise serves no reactions (#1548).
 * A message replied to whose id is in `unreadable`, one the caller has found
 * the reader may not read, carries no text and no author: only its id, its
 * place in the chat and its revision, so a reply still shows what it answers.
 *
 * The users a message mentions are the ids stored with it, in the order its
 * text names them, so no Markdown is parsed here (#1954). The send or edit
 * that stored them kept a mention only for a user who could read the chat,
 * and none for an id that code spells. For a message older than the column,
 * the migration read the ids by pattern, so they can hold one that only code
 * spells, until an edit changes the text. The users are named in one read for
 * all the rows, which asks nothing when no message names anyone. Names come
 * only from the event's own attendees, those a host has removed included, so
 * a mention of someone removed since still shows a name, and an id that is no
 * attendee's names nobody. A deleted message names nobody. The text of a
 * message replied to is served as it is stored, and the users it mentions are
 * not named.
 */
export async function toChatMessageDtos(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  rows: readonly ChatMessageRow[],
  unreadable: ReadonlySet<string> = new Set(),
): Promise<ChatMessageDto[]> {
  const mentioned = rows.map(shownMentionIds);
  const attendees = await mentionedAttendees(db, eventId, mentioned.flat());

  return rows.map((row, index) => ({
    id: row.id,
    eventId: row.eventId,
    sequence: row.sequence,
    revision: row.revision,
    body: shownBody(row),
    author: toAuthor(row.author),
    replyTo: toReplyTo(row.replyTo, unreadable),
    occurrence: toOccurrenceTag(row),
    mentions: mentioned[index].flatMap((userId) => attendees.get(userId) ?? []),
    reactions: toReactions(row),
    clientRequestId: row.clientRequestId,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deletedAt: row.deletedAt,
  }));
}

/** A message's text, or null once it is deleted, whatever its row still holds. */
function shownBody(message: Pick<ChatMessageRow, 'body' | 'deletedAt'>): string | null {
  return message.deletedAt === null ? message.body : null;
}

/** The ids of the users a message mentions, or none once it is deleted, whatever its row still holds. */
function shownMentionIds(message: Pick<ChatMessageRow, 'deletedAt' | 'mentionedUserIds'>): readonly string[] {
  return message.deletedAt === null ? message.mentionedUserIds : [];
}

/**
 * A message's reactions by emoji, each with who reacted with it, or none once
 * it is deleted (#1548). The rows come oldest first, so the emoji are in the
 * order each was first reacted with, and so are the users under one.
 */
function toReactions({ deletedAt, reactions }: Pick<ChatMessageRow, 'deletedAt' | 'reactions'>): ChatReactionDto[] {
  if (deletedAt !== null) {
    return [];
  }

  const byEmoji = new Map<string, string[]>();

  for (const { emoji, userId } of reactions) {
    const userIds = byEmoji.get(emoji);

    if (userIds === undefined) {
      byEmoji.set(emoji, [userId]);
    } else {
      userIds.push(userId);
    }
  }

  return [...byEmoji].map(([emoji, userIds]) => ({ emoji, userIds }));
}

/** Null for an author whose account is deleted, which leaves the message with no name on it (#1277). */
function toAuthor(user: ChatUserRow | null): ChatAuthorDto | null {
  return user === null ? null : toChatAuthor(user);
}

/** A user as the event chat names them, for a place that has one (#1552). */
export function toChatAuthor(user: ChatUserRow): ChatAuthorDto {
  return {
    id: user.id,
    username: user.username,
    displayName: user.profile?.displayName ?? null,
    avatarUrl: user.profile?.avatarUrl ?? null,
  };
}

function toReplyTo(message: ChatMessageRow['replyTo'], unreadable: ReadonlySet<string>): ChatReplyToDto | null {
  if (message === null) {
    return null;
  }

  const isRead = !unreadable.has(message.id);

  return {
    id: message.id,
    sequence: message.sequence,
    revision: message.revision,
    body: isRead ? shownBody(message) : null,
    author: isRead ? toAuthor(message.author) : null,
    deletedAt: message.deletedAt,
  };
}

/**
 * The occurrence tag as the message's own columns keep it (#1543). The flag
 * says whether the message was tagged: removing the occurrence nulls its id,
 * and an occurrence still to be decided has no label and no start date, so
 * none of those can tell a removed tag from no tag.
 */
function toOccurrenceTag(row: ChatMessageRow): ChatOccurrenceTagDto | null {
  if (!row.occurrenceTagged) {
    return null;
  }

  return {
    id: row.occurrenceId,
    label: row.occurrenceLabel,
    startDate: row.occurrenceStartDate,
    removed: row.occurrenceId === null,
  };
}

/**
 * The event's attendees among `userIds`, keyed by user id, by the names to
 * show for a mention of them. No attendee row is left out for being removed,
 * and the read applies no actor's ability, as the rest of the view doesn't.
 */
async function mentionedAttendees(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  userIds: readonly string[],
): Promise<ReadonlyMap<string, ChatMentionDto>> {
  const named = new Map<string, ChatMentionDto>();
  const distinct = [...new Set(userIds)];

  if (distinct.length === 0) {
    return named;
  }

  const attendees = await db.eventAttendee.findMany({
    where: { eventId, userId: { in: distinct } },
    select: MENTIONED_ATTENDEE_SELECT,
  });

  for (const { user } of attendees) {
    if (user !== null) {
      named.set(user.id, {
        userId: user.id,
        username: user.username,
        displayName: user.profile?.displayName ?? null,
      });
    }
  }

  return named;
}
