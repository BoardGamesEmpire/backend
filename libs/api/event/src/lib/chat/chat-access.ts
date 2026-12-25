import type { Actor } from '@bge/actor-context';
import { sessionUserId } from '@bge/actor-context';
import type { EventParticipationStatus, Prisma } from '@bge/database';
import { EventChatAccess, SystemRole } from '@bge/database';
import { CHAT_ACCESS_STATUSES } from './chat-access-levels';
import type { ChatFacts, ChatPolicy } from './chat-facts';
import { loadChatFacts } from './chat-facts';

/** Why a user can't read an event chat, as a stable code (#1543). */
export type ChatReadRefusal =
  'EVENT_CHAT_USER_REQUIRED' | 'EVENT_CHAT_NOT_FOUND' | 'EVENT_CHAT_OFF' | 'EVENT_CHAT_READ_NOT_ALLOWED';

/**
 * Why a user who reads an event chat can't post in it, or edit their own
 * message, as a stable code (#1543, #1545). A post is never refused
 * `EVENT_CHAT_EDIT_NOT_ALLOWED`; only an edit is.
 */
export type ChatPostRefusal =
  'EVENT_CHAT_READ_ONLY' | 'EVENT_CHAT_POST_NOT_ALLOWED' | 'EVENT_CHAT_MUTED' | 'EVENT_CHAT_EDIT_NOT_ALLOWED';

/**
 * Whether a reader may post, or edit their own message (#1543, #1545). An
 * edit asks what a post does, and the edit-own grant too. A refusal carries
 * the end of the host mute behind it, null when it has none or isn't a host
 * mute.
 */
export type ChatPost =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly mutedUntil: Date | null; readonly refusal: ChatPostRefusal };

/**
 * One user's access to one event chat (#1543). A reader's `attendeeId` is the
 * attendee row they read and post as, and `moderates` says whether their event
 * role may delete anyone's message there, as a host, co-host and event
 * moderator's may.
 *
 * A reader's own messages follow the grants of their event role (#1545).
 * `mayDeleteOwn` is the delete-own grant alone: an author under a host mute,
 * or in a cancelled or archived event, can still delete what they wrote.
 * `edit` is `post` where the role holds the edit-own grant, so an edit meets
 * every refusal a post does, and is refused `EVENT_CHAT_EDIT_NOT_ALLOWED`,
 * ahead of them, where it doesn't, a host, co-host or event moderator included.
 */
export type ChatAccess =
  | { readonly canRead: false; readonly refusal: ChatReadRefusal }
  | {
      readonly attendeeId: string;
      readonly canRead: true;
      readonly edit: ChatPost;
      readonly mayDeleteOwn: boolean;
      readonly moderates: boolean;
      readonly post: ChatPost;
    };

/** The schema's defaults, which an event with no policy row reads as (#1544). */
export const DEFAULT_CHAT_POLICY: ChatPolicy = {
  chatEnabled: true,
  chatReadAccess: EventChatAccess.AllAttendees,
  chatPostAccess: EventChatAccess.AllAttendees,
  chatSpectatorsMayPost: false,
};

function admits(level: EventChatAccess, status: EventParticipationStatus): boolean {
  return CHAT_ACCESS_STATUSES[level].includes(status);
}

function refusePost(refusal: ChatPostRefusal, mutedUntil: Date | null = null): ChatPost {
  return { allowed: false, refusal, mutedUntil };
}

/**
 * A host mute holds from when it was set until its end, if it has one. At its
 * end it no longer holds (#1543). The host mute's routes read it the same way
 * (#1552).
 */
export function isHostMuted(facts: ChatFacts, now: Date): boolean {
  return facts.hostMutedAt !== null && (facts.hostMutedUntil === null || facts.hostMutedUntil > now);
}

/**
 * Why an attendee can't read, or null when they can. Their event role must
 * hold the chat's read (#1543). Past that, whoever moderates the chat always reads (#1544).
 * For anyone else, with the chat off it is hidden from them, and its messages
 * are kept (#1544).
 */
function readRefusal(facts: ChatFacts, policy: ChatPolicy): ChatReadRefusal | null {
  if (!facts.grants.read) {
    return 'EVENT_CHAT_READ_NOT_ALLOWED';
  }

  if (facts.grants.moderate) {
    return null;
  }

  if (!policy.chatEnabled) {
    return 'EVENT_CHAT_OFF';
  }

  if (!admits(policy.chatReadAccess, facts.status)) {
    return 'EVENT_CHAT_READ_NOT_ALLOWED';
  }

  return null;
}

function decidePost(facts: ChatFacts, policy: ChatPolicy, now: Date): ChatPost {
  // Cancelled or archived, the chat is read-only for everyone, hosts included;
  // reopening or unarchiving restores posting (#1544).
  if (facts.cancelledAt !== null || facts.archivedAt !== null) {
    return refusePost('EVENT_CHAT_READ_ONLY');
  }

  // An event role that doesn't hold the chat's post never posts, whatever
  // the event policy says (#1543).
  if (!facts.grants.post) {
    return refusePost('EVENT_CHAT_POST_NOT_ALLOWED');
  }

  // Hosts, co-hosts and event moderators always post, the chat off included
  // (#1544).
  if (facts.grants.moderate) {
    return { allowed: true };
  }

  // A spectator posts only where the event policy lets spectators post
  // (#1544).
  if (facts.role === SystemRole.EventSpectator && !policy.chatSpectatorsMayPost) {
    return refusePost('EVENT_CHAT_POST_NOT_ALLOWED');
  }

  if (!admits(policy.chatPostAccess, facts.status)) {
    return refusePost('EVENT_CHAT_POST_NOT_ALLOWED');
  }

  // The host mute is checked last, so a reader who couldn't post anyway is
  // told why, with no host mute's end to wait for (#1543).
  if (isHostMuted(facts, now)) {
    return refusePost('EVENT_CHAT_MUTED', facts.hostMutedUntil);
  }

  return { allowed: true };
}

/**
 * Decides an attendee's access to their event's event chat from the facts
 * alone (#1543, #1544), with no actor and no ability: the event chat is
 * reached only through attendance, which no wildcard grant stands in for
 * (#1553). Null facts, or an attendee with no event role, are not found.
 */
export function decideChatAccess(facts: ChatFacts | null, now: Date): ChatAccess {
  if (facts === null || facts.role === null) {
    return { canRead: false, refusal: 'EVENT_CHAT_NOT_FOUND' };
  }

  const policy = facts.policy ?? DEFAULT_CHAT_POLICY;
  const refusal = readRefusal(facts, policy);

  if (refusal !== null) {
    return { canRead: false, refusal };
  }

  const post = decidePost(facts, policy, now);

  return {
    canRead: true,
    attendeeId: facts.attendeeId,
    moderates: facts.grants.moderate,
    mayDeleteOwn: facts.grants.deleteOwn,
    post,
    // Without the edit grant, the edit is refused for that first, whatever
    // else would refuse the post, and names no host mute's end (#1545).
    edit: facts.grants.editOwn ? post : refusePost('EVENT_CHAT_EDIT_NOT_ALLOWED'),
  };
}

/**
 * The one entry point to one event's chat access (#1543): every chat route
 * under an event (#1545) and the chat live topic's authorize (#1546) call it,
 * so the two can't disagree about who takes part. It takes the actor
 * explicitly, the route's caller or the topic's subscriber, never the actor in
 * scope. A read across many events, such as the list of event chats (#1874),
 * gives each event's facts to {@link decideChatAccess} instead.
 *
 * Reading asks the ability too, past this function, and there the two differ
 * for one reader: someone a direct denial hides a message from. The history
 * leaves that message out, and the live topic refuses them, since a frame goes
 * to every subscriber (`ChatMessageService.isWholeChatReadable`).
 *
 * Only a registered user signed in as themself takes part. An API key, a
 * plugin (even one acting for a user), the system, a foreign system and an
 * anonymous user are refused before anything is read, so the refusal says
 * nothing about the event. Whether anonymous users join is #488's to decide.
 */
export async function chatAccess(
  db: Pick<Prisma.TransactionClient, 'eventAttendee'>,
  actor: Actor,
  eventId: string,
  now: Date = new Date(),
): Promise<ChatAccess> {
  const userId = sessionUserId(actor);

  if (userId === null) {
    return { canRead: false, refusal: 'EVENT_CHAT_USER_REQUIRED' };
  }

  return decideChatAccess(await loadChatFacts(db, userId, eventId), now);
}
