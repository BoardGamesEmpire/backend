import type { Actor } from '@bge/actor-context';
import { sessionUserId } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Http } from '@status/codes';
import type { ChatAccess, ChatPost, ChatPostRefusal, ChatReadRefusal } from './chat-access';
import { chatAccess } from './chat-access';

/** The access of a user who reads an event chat (#1545). */
export type ChatReader = Extract<ChatAccess, { canRead: true }>;

/**
 * The sentence each access refusal reads as. Keyed by every refusal there is:
 * a new one won't compile until it has a sentence (#1545).
 */
const ACCESS_MESSAGE = {
  EVENT_CHAT_USER_REQUIRED: 'errors.event_chat.user_required',
  EVENT_CHAT_NOT_FOUND: 'errors.event_chat.not_found',
  EVENT_CHAT_OFF: 'errors.event_chat.off',
  EVENT_CHAT_READ_NOT_ALLOWED: 'errors.event_chat.read_not_allowed',
  EVENT_CHAT_READ_ONLY: 'errors.event_chat.read_only',
  EVENT_CHAT_POST_NOT_ALLOWED: 'errors.event_chat.post_not_allowed',
  EVENT_CHAT_MUTED: 'errors.event_chat.muted',
  EVENT_CHAT_EDIT_NOT_ALLOWED: 'errors.event_chat.edit_not_allowed',
} as const satisfies Record<ChatPostRefusal | ChatReadRefusal, I18nPath>;

/**
 * Why a user can't read an event chat: 404 when there is none for them to
 * find, and 403 for every other refusal (#1545).
 */
export function chatReadRefusal(refusal: ChatReadRefusal): CodedHttpException {
  const status = refusal === 'EVENT_CHAT_NOT_FOUND' ? Http.NotFound : Http.Forbidden;

  return new CodedHttpException(status, refusal, t(ACCESS_MESSAGE[refusal]));
}

/**
 * The id of the user `actor` is signed in as, throwing 403
 * `EVENT_CHAT_USER_REQUIRED` for any other actor, a missing one included
 * (#1545). Only a registered user signed in as themself takes part in an event
 * chat, so a chat write names its author by this, before anything is read or
 * locked for them.
 */
export function requireChatUserId(actor: Actor | null): string {
  const userId = sessionUserId(actor);

  if (userId === null) {
    throw chatReadRefusal('EVENT_CHAT_USER_REQUIRED');
  }

  return userId;
}

/**
 * The actor's access to an event chat they can read, throwing the coded
 * refusal of one they can't ({@link chatReadRefusal}, #1545). An actor that
 * isn't a user signed in as themself, or is missing, is refused
 * `EVENT_CHAT_USER_REQUIRED` before anything is read.
 */
export async function requireChatReader(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  actor: Actor | null,
  eventId: string,
  now?: Date,
): Promise<ChatReader> {
  if (actor === null) {
    throw chatReadRefusal('EVENT_CHAT_USER_REQUIRED');
  }

  const access = await chatAccess(db, actor, eventId, now);

  if (!access.canRead) {
    throw chatReadRefusal(access.refusal);
  }

  return access;
}

/**
 * The 403 a reader whose `post` isn't allowed is refused with (#1545). Only a
 * host mute has an end to wait for, so only `EVENT_CHAT_MUTED` carries
 * `mutedUntil`: an ISO string, or null while the host mute holds until it is
 * lifted. The chat's live topic refuses a typing signal with it too (#1549).
 */
export function chatPostRefusal(post: Extract<ChatPost, { allowed: false }>): CodedHttpException {
  const { mutedUntil, refusal } = post;
  const fields = refusal === 'EVENT_CHAT_MUTED' ? { mutedUntil: mutedUntil?.toISOString() ?? null } : undefined;

  return new CodedHttpException(Http.Forbidden, refusal, t(ACCESS_MESSAGE[refusal]), { fields });
}

/**
 * Refuses a reader whose `post` isn't allowed, with {@link chatPostRefusal}
 * (#1545). Give it a reader's `post` for a send and their `edit` for an edit.
 */
export function assertMayPost(post: ChatPost): void {
  if (!post.allowed) {
    throw chatPostRefusal(post);
  }
}

/** 403 for deleting a message that isn't the reader's to delete, by the delete-own grant or by moderating (#1545). */
export function chatDeleteNotAllowed(): CodedHttpException {
  return new CodedHttpException(
    Http.Forbidden,
    'EVENT_CHAT_DELETE_NOT_ALLOWED',
    t('errors.event_chat.delete_not_allowed'),
  );
}

/** 403 for editing someone else's message, which no one may, a host, co-host or event moderator included (#1545). */
export function chatNotAuthor(): CodedHttpException {
  return new CodedHttpException(Http.Forbidden, 'EVENT_CHAT_NOT_AUTHOR', t('errors.event_chat.not_author'));
}

/** 404 for a message that isn't in the event chat, whether never there or another event's (#1545). */
export function chatMessageNotFound(): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'EVENT_CHAT_MESSAGE_NOT_FOUND',
    t('errors.event_chat.message_not_found'),
  );
}

/** 409 for editing, or reacting to, a message deleted since, whose placeholder takes neither (#1545, #1548). */
export function chatMessageDeleted(): CodedHttpException {
  return new CodedHttpException(Http.Conflict, 'EVENT_CHAT_MESSAGE_DELETED', t('errors.event_chat.message_deleted'));
}

/** 400 for a message with nothing that can be shown once it is sanitized, or that can't be stored (#1545). */
export function chatMessageEmpty(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'EVENT_CHAT_MESSAGE_EMPTY', t('errors.event_chat.message_empty'));
}

/** 400 for a message that mentions more than `max` people. The limit is kept as a field (#1545). */
export function chatTooManyMentions(max: number): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'EVENT_CHAT_TOO_MANY_MENTIONS',
    t('errors.event_chat.too_many_mentions', { max }),
    { fields: { max } },
  );
}

/** 400 for a reaction that isn't a single emoji the server knows (#1548). */
export function chatReactionInvalid(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'EVENT_CHAT_REACTION_INVALID',
    t('errors.event_chat.reaction_invalid'),
  );
}

/** 409 for a new emoji on a message that holds `max` different ones already. The limit is kept as a field (#1548). */
export function chatTooManyReactions(max: number): CodedHttpException {
  return new CodedHttpException(
    Http.Conflict,
    'EVENT_CHAT_TOO_MANY_REACTIONS',
    t('errors.event_chat.too_many_reactions', { max }),
    { fields: { max } },
  );
}

/** 400 for a reply to a message that isn't in the event chat (#1545). */
export function chatReplyNotFound(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'EVENT_CHAT_REPLY_NOT_FOUND', t('errors.event_chat.reply_not_found'));
}

/** 400 for an occurrence tag that isn't one of the event's occurrences (#1545). */
export function chatOccurrenceNotFound(): CodedHttpException {
  return new CodedHttpException(
    Http.BadRequest,
    'EVENT_CHAT_OCCURRENCE_NOT_FOUND',
    t('errors.event_chat.occurrence_not_found'),
  );
}

/** 400 for a page asked for both before one point and after another (#1545). */
export function chatCursorConflict(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'EVENT_CHAT_CURSOR_CONFLICT', t('errors.event_chat.cursor_conflict'));
}

/**
 * 403 for a host mute, or the lifting of one, by someone who doesn't moderate
 * the event chat: an organizer of the event included, since only the event
 * role's delete-any grant moderates (#1552).
 */
export function chatMuteNotAllowed(): CodedHttpException {
  return new CodedHttpException(Http.Forbidden, 'EVENT_CHAT_MUTE_NOT_ALLOWED', t('errors.event_chat.mute_not_allowed'));
}

/**
 * 404 for a host mute on someone who isn't an attendee of this event: never
 * one, one a host removed, or a guest with no account, who has no chat to be
 * held out of (#1552).
 */
export function chatAttendeeNotFound(): CodedHttpException {
  return new CodedHttpException(
    Http.NotFound,
    'EVENT_CHAT_ATTENDEE_NOT_FOUND',
    t('errors.event_chat.attendee_not_found'),
  );
}

/** 409 for a host mute on someone who moderates the event chat, the caller included (#1552). */
export function chatAttendeeNotMutable(): CodedHttpException {
  return new CodedHttpException(
    Http.Conflict,
    'EVENT_CHAT_ATTENDEE_NOT_MUTABLE',
    t('errors.event_chat.attendee_not_mutable'),
  );
}

/** 400 for a host mute that would end at a time that has passed (#1552). */
export function chatMuteEndPast(): CodedHttpException {
  return new CodedHttpException(Http.BadRequest, 'EVENT_CHAT_MUTE_END_PAST', t('errors.event_chat.mute_end_past'));
}
