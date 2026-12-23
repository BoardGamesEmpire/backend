/** The name of the event chat's live topic type (#1546). */
export const EVENT_CHAT_LIVE_TOPIC_TYPE = 'event-chat';

/** The frame names an event chat's live topic sends, each about one chat message (#1546). */
export enum ChatLiveFrames {
  MessageCreated = 'chat:message_created',
  MessageDeleted = 'chat:message_deleted',
  MessageEdited = 'chat:message_edited',
  ReactionChanged = 'chat:reaction_changed',
}

/** The live topic of one event's event chat (#1546). */
export function eventChatTopic(eventId: string): string {
  return `event:${eventId}:chat`;
}
