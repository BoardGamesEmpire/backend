import { DatabaseService } from '@bge/database';
import type {
  LiveAuthorization,
  LiveRefusal,
  LiveSignal,
  LiveSignalVerdict,
  LiveSubscriber,
  LiveTopicAffectedBy,
  LiveTopicSignals,
  LiveTopicType,
} from '@bge/live';
import { RegisterLiveTopicType } from '@bge/live';
import { Injectable } from '@nestjs/common';
import {
  AttendeeRemovedEvent,
  AttendeeRoleChangedEvent,
  AttendeeStatusUpdatedEvent,
} from '../../attendee/events/attendee.events';
import { EventDeletedEvent } from '../../events/event.events';
import {
  EventArchivedEvent,
  EventCancelledEvent,
  EventReopenedEvent,
  EventUnarchivedEvent,
} from '../../lifecycle/events/event-lifecycle.events';
import { EventPolicyUpdatedEvent } from '../../policy/events/event-policy.events';
import type { ChatPost, ChatPostRefusal, ChatReadRefusal } from '../chat-access';
import { chatAccess, DEFAULT_CHAT_POLICY } from '../chat-access';
import { ChatMessageService } from '../chat-message.service';
import type { ChatReader } from '../chat-refusals';
import { chatPostRefusal, chatReadRefusal } from '../chat-refusals';
import { ChatHostMutedEvent, ChatHostUnmutedEvent } from '../events/chat.events';
import {
  CHAT_TYPING_SIGNAL,
  ChatLiveFrames,
  EVENT_CHAT_LIVE_TOPIC_TYPE,
  eventChatTopic,
} from './event-chat-live.constants';

/** The live topic strings this type owns: `event:<eventId>:chat`. */
const TOPIC_PATTERN = /^event:([A-Za-z0-9_-]+):chat$/;

/** Whether a subscriber may post, or edit their own message, as `ChatPost` reads in a frame (#1546). */
type ChatPostState =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly mutedUntil: string | null; readonly refusal: ChatPostRefusal };

/**
 * What the event chat's live topic tells a subscriber about their own access,
 * which no REST route reports, so a client knows which controls to offer
 * (#1546).
 */
interface ChatTopicState {
  readonly edit: ChatPostState;
  readonly mayDeleteOwn: boolean;
  readonly moderates: boolean;
  readonly post: ChatPostState;
}

/**
 * The live topic of one event chat, `event:<eventId>:chat` (#1546), which its
 * messages are published to as they are sent, edited and deleted, and as their
 * reactions change (#1548).
 *
 * `authorize` is `chatAccess`, the one the REST routes ask, on the
 * subscriber's own actor. Past that it asks the subscriber's ability, and
 * admits only a reader of the whole chat: a frame goes to every subscriber, so
 * it can't leave a message out for one of them. A reader whose direct denial
 * hides some message is refused `EVENT_CHAT_READ_NOT_ALLOWED` and keeps the
 * REST read, which leaves those messages out. No route writes such a denial
 * today. Only a chat the subscriber has no part in reads as not found; the
 * other refusals are met only by an attendee, and pass through.
 *
 * It takes one signal, `typing`, relayed to everyone else as `chat:typing`
 * (#1549). Each one is judged as its sender, as a send would be: a sender who
 * turned sharing typing off is dropped, and one who couldn't post is refused.
 * A host mute that has ended counts by the clock here, with no re-check.
 *
 * A host mute and its lifting each have an `affectedBy` entry, which re-checks
 * the one attendee at once (#1552). Three changes can alter the answer and are
 * in no entry, so the live sweep finds them, within 5 minutes:
 * - A household's deletion, which takes its events out of the live ones. It
 *   refuses every chat write from then on, so nothing is published to a
 *   subscriber in between.
 * - The Owner editing an event role's chat permissions. It touches every
 *   event, and a re-check names one live topic or one user, not every
 *   subscriber of a type. Someone who loses the read that way can receive
 *   messages until the sweep reaches them.
 * - A host mute reaching its end, which no domain event announces. The state
 *   gave the subscriber that time as `mutedUntil`, and REST takes their posts
 *   from then on, so a client offers posting again at that time, and doesn't
 *   wait for the `topic:state` the sweep sends.
 */
@RegisterLiveTopicType()
@Injectable()
export class EventChatLiveTopic implements LiveTopicType<{ eventId: string }, ChatTopicState> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [
    {
      event: AttendeeRemovedEvent.eventName,
      targets: (payload) =>
        payload instanceof AttendeeRemovedEvent ? userTarget(payload.after.eventId, payload.after.userId) : [],
    },
    // What an attendee may read, post and moderate follows their event role (#1547).
    {
      event: AttendeeRoleChangedEvent.eventName,
      targets: (payload) =>
        payload instanceof AttendeeRoleChangedEvent ? userTarget(payload.after.eventId, payload.after.userId) : [],
    },
    // A host mute, or its lifting, is on one attendee, whose `topic:state` then
    // carries `EVENT_CHAT_MUTED` and its `mutedUntil`, or lets them post again,
    // at once and not at the sweep (#1552).
    hostMuteChange(ChatHostMutedEvent.eventName, ChatHostMutedEvent),
    hostMuteChange(ChatHostUnmutedEvent.eventName, ChatHostUnmutedEvent),
    {
      // A change to the notes alone emits this too (#903), and alters nothing here.
      event: AttendeeStatusUpdatedEvent.eventName,
      targets: (payload) =>
        payload instanceof AttendeeStatusUpdatedEvent && payload.before.status !== payload.after.status
          ? userTarget(payload.after.eventId, payload.after.userId)
          : [],
    },
    {
      event: EventPolicyUpdatedEvent.eventName,
      targets: (payload) =>
        payload instanceof EventPolicyUpdatedEvent &&
        Object.keys(DEFAULT_CHAT_POLICY).some((field) => field in payload.after)
          ? [{ topic: eventChatTopic(payload.eventId) }]
          : [],
    },
    everyoneOn(EventCancelledEvent.eventName, EventCancelledEvent),
    everyoneOn(EventReopenedEvent.eventName, EventReopenedEvent),
    everyoneOn(EventArchivedEvent.eventName, EventArchivedEvent),
    everyoneOn(EventUnarchivedEvent.eventName, EventUnarchivedEvent),
    everyoneOn(EventDeletedEvent.eventName, EventDeletedEvent),
  ];

  readonly name = EVENT_CHAT_LIVE_TOPIC_TYPE;

  readonly signals: LiveTopicSignals<{ eventId: string }> = {
    decide: (signal) => this.decideTyping(signal),
    names: [CHAT_TYPING_SIGNAL],
  };

  constructor(
    private readonly db: DatabaseService,
    private readonly messages: ChatMessageService,
  ) {}

  async authorize(
    { actor }: LiveSubscriber,
    { eventId }: { eventId: string },
  ): Promise<LiveAuthorization<ChatTopicState>> {
    const access = await chatAccess(this.db, actor, eventId);

    if (!access.canRead) {
      return { allowed: false, refusal: readRefusal(access.refusal) };
    }

    if (!(await this.messages.isWholeChatReadable(eventId))) {
      return { allowed: false, refusal: chatReadRefusal('EVENT_CHAT_READ_NOT_ALLOWED') };
    }

    return { allowed: true, state: stateOf(access) };
  }

  parse(topic: string): { eventId: string } | null {
    const eventId = TOPIC_PATTERN.exec(topic)?.[1];

    return eventId === undefined ? null : { eventId };
  }

  /**
   * The verdict on a `typing` signal (#1549). The sender's own setting is read
   * first, so a sender who turned sharing typing off costs nothing more, and is
   * answered nothing. A user with no settings row shares it, as the column's
   * default says.
   */
  private async decideTyping({ params, subscriber }: LiveSignal<{ eventId: string }>): Promise<LiveSignalVerdict> {
    const settings = await this.db.userPreferences.findUnique({
      where: { userId: subscriber.userId },
      select: { shareTyping: true },
    });
    if (settings?.shareTyping === false) {
      return { outcome: 'drop' };
    }

    const access = await chatAccess(this.db, subscriber.actor, params.eventId);
    if (!access.canRead) {
      return { outcome: 'refuse', refusal: readRefusal(access.refusal) };
    }

    if (!access.post.allowed) {
      return { outcome: 'refuse', refusal: chatPostRefusal(access.post) };
    }

    return { outcome: 'relay', frame: ChatLiveFrames.Typing, data: { userId: subscriber.userId } };
  }
}

/** A read refusal as the live namespace takes it: a chat the user has no part in is its plain not-found (#1546). */
function readRefusal(refusal: ChatReadRefusal): LiveRefusal {
  return refusal === 'EVENT_CHAT_NOT_FOUND' ? 'not-found' : chatReadRefusal(refusal);
}

/** The one user's subscription to the event's chat, or nobody for a guest, who has no account. */
function userTarget(eventId: string, userId: string | null) {
  return userId === null ? [] : [{ topic: eventChatTopic(eventId), userId }];
}

/**
 * An entry that re-checks the one user a host mute event is about, on the chat
 * of the event it names. The user and the event are read from `after`, which
 * both a host mute and its lifting set (#1552).
 */
function hostMuteChange(
  event: string,
  type: abstract new (...args: never[]) => ChatHostMutedEvent | ChatHostUnmutedEvent,
): LiveTopicAffectedBy {
  return {
    event,
    targets: (payload) => (payload instanceof type ? userTarget(payload.after.eventId, payload.after.userId) : []),
  };
}

/** An entry that re-checks everyone on the chat of the event a domain event of `type` is about. */
function everyoneOn(
  event: string,
  type: abstract new (...args: never[]) => { readonly subjectId: string },
): LiveTopicAffectedBy {
  return {
    event,
    targets: (payload) => (payload instanceof type ? [{ topic: eventChatTopic(payload.subjectId) }] : []),
  };
}

function stateOf({ edit, mayDeleteOwn, moderates, post }: ChatReader): ChatTopicState {
  return { edit: postState(edit), mayDeleteOwn, moderates, post: postState(post) };
}

function postState(post: ChatPost): ChatPostState {
  return post.allowed
    ? { allowed: true }
    : { allowed: false, mutedUntil: post.mutedUntil?.toISOString() ?? null, refusal: post.refusal };
}
