export enum ChatEvents {
  HostMuted = 'event.chat.host_muted',
  HostUnmuted = 'event.chat.host_unmuted',
  MessageDeleted = 'event.chat.message_deleted',
  MessageEdited = 'event.chat.message_edited',
  MessageRemoved = 'event.chat.message_removed',
  MessageSent = 'event.chat.message_sent',
  ReactionChanged = 'event.chat.reaction_changed',
}

/**
 * The route of one reaction, global prefix included, as `ChatReactionController`
 * serves it. Its last segment is the emoji, which the api keeps out of its logs
 * and traces (#1548).
 */
export const CHAT_REACTION_PATH = '/api/events/:eventId/chat/messages/:messageId/reactions/:emoji';
