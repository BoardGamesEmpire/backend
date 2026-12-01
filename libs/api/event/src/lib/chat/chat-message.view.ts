import { storedMentionIds } from '@bge/content-format';
import type { Prisma } from '@bge/database';
import { ATTENDEE_USER_AND_ROLE_INCLUDE } from '../constants/attendee-user-and-role.constant';
import type {
  ChatAuthorDto,
  ChatMentionDto,
  ChatMessageDto,
  ChatOccurrenceTagDto,
  ChatReplyToDto,
} from './dto/chat-message.dto';
import { MAX_CHAT_MENTIONS } from './dto/send-chat-message.dto';

/**
 * A user as an event chat names them (#1545): by username, display name and
 * avatar, which show with a user wherever they appear. It is the select an
 * event's attendee list reads its users with, not a second spelling of it, so
 * the chat and the list can't come to name the same people differently.
 */
const CHAT_USER_SELECT = ATTENDEE_USER_AND_ROLE_INCLUDE.user.select;

/**
 * What a chat message's view reads (#1545). It is a select, so a column added
 * to the model is served only once it is named here, to every reader of the
 * event chat.
 *
 * It names no relation of the event's, so a message can't carry the event or
 * its attendees out with it, and no reactions. The occurrence tag is read
 * from the message's own columns, as it was when the message was sent, never
 * from the occurrence.
 */
export const CHAT_MESSAGE_SELECT = {
  id: true,
  eventId: true,
  sequence: true,
  body: true,
  clientRequestId: true,
  occurrenceId: true,
  occurrenceTagged: true,
  occurrenceLabel: true,
  occurrenceStartDate: true,
  createdAt: true,
  editedAt: true,
  deletedAt: true,

  author: { select: CHAT_USER_SELECT },

  replyTo: {
    select: { id: true, sequence: true, body: true, deletedAt: true, author: { select: CHAT_USER_SELECT } },
  },
} as const satisfies Prisma.EventChatMessageSelect;

/** A chat message as {@link CHAT_MESSAGE_SELECT} reads it. */
export type ChatMessageRow = Prisma.EventChatMessageGetPayload<{ select: typeof CHAT_MESSAGE_SELECT }>;

/** A user as {@link CHAT_USER_SELECT} reads them. */
type ChatUserRow = Prisma.UserGetPayload<{ select: typeof CHAT_USER_SELECT }>;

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
 * delete erases it, and a row that still held some would serve none here.
 *
 * The users a message mentions are found in its stored text by pattern, with
 * no Markdown parsed, and named in one read for all the rows, which asks
 * nothing when no message names anyone. Names come only from the event's own
 * attendees, those a host has removed included, so a mention of someone
 * removed since still shows a name, and an id that is no attendee's names
 * nobody. The text of a message replied to is served as it is stored, and the
 * users it mentions are not named.
 *
 * The pattern finds what code spells as a mention too, so stored text can
 * spell more ids than a message may mention. Only the first
 * {@link MAX_CHAT_MENTIONS} of a message are looked up, which bounds the read
 * by the number of rows.
 */
export async function toChatMessageDtos(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  eventId: string,
  rows: readonly ChatMessageRow[],
): Promise<ChatMessageDto[]> {
  const mentioned = rows.map((row) => storedMentionIds(shownBody(row) ?? '').slice(0, MAX_CHAT_MENTIONS));
  const attendees = await mentionedAttendees(db, eventId, mentioned.flat());

  return rows.map((row, index) => ({
    id: row.id,
    eventId: row.eventId,
    sequence: row.sequence,
    body: shownBody(row),
    author: toAuthor(row.author),
    replyTo: toReplyTo(row.replyTo),
    occurrence: toOccurrenceTag(row),
    mentions: mentioned[index].flatMap((userId) => attendees.get(userId) ?? []),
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

/** Null for an author whose account is deleted, which leaves the message with no name on it (#1277). */
function toAuthor(user: ChatUserRow | null): ChatAuthorDto | null {
  if (user === null) {
    return null;
  }

  return {
    id: user.id,
    username: user.username,
    displayName: user.profile?.displayName ?? null,
    avatarUrl: user.profile?.avatarUrl ?? null,
  };
}

function toReplyTo(message: ChatMessageRow['replyTo']): ChatReplyToDto | null {
  if (message === null) {
    return null;
  }

  return {
    id: message.id,
    sequence: message.sequence,
    body: shownBody(message),
    author: toAuthor(message.author),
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
