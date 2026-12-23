/** The name of the event chat's live topic type (#1546). */
export const EVENT_CHAT_LIVE_TOPIC_TYPE = 'event-chat';

/** The frame names an event chat's live topic sends: one about a chat message (#1546), or who is typing (#1549). */
export enum ChatLiveFrames {
  MessageCreated = 'chat:message_created',
  MessageDeleted = 'chat:message_deleted',
  MessageEdited = 'chat:message_edited',
  ReactionChanged = 'chat:reaction_changed',

  /**
   * Someone else is typing: `{ userId }`, relayed from their `typing` signal
   * (#1549). A client shows them as typing for about 6 seconds after the last
   * frame, and stops at once when a message from them arrives. Nothing says
   * they stopped typing.
   */
  Typing = 'chat:typing',
}

/** The signal a subscriber sends on an event chat's live topic while typing there (#1549). */
export const CHAT_TYPING_SIGNAL = 'typing';

/** The live topic of one event's event chat (#1546). */
export function eventChatTopic(eventId: string): string {
  return `event:${eventId}:chat`;
}
