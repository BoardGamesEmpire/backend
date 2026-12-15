const LIVE_TOPIC_ROOM_PREFIX = 'topic:';

/**
 * The socket.io room every subscriber of one live topic joins (#1533). The
 * whole live topic string names it, so two live topic types can't share a room.
 */
export function liveTopicRoom(topic: string): string {
  return `${LIVE_TOPIC_ROOM_PREFIX}${topic}`;
}

/**
 * The live topic a room is named after, the inverse of {@link liveTopicRoom}, or
 * null for a room that isn't a live topic's, such as a user's or a session's (#1538).
 * A process that only sees a room name, such as an emitter's failure log, uses it
 * to name the live topic.
 */
export function topicOfRoom(room: string): string | null {
  if (!room.startsWith(LIVE_TOPIC_ROOM_PREFIX) || room.length === LIVE_TOPIC_ROOM_PREFIX.length) {
    return null;
  }

  return room.slice(LIVE_TOPIC_ROOM_PREFIX.length);
}

/** The room of every socket a user has open, so a user-wide change reaches all of them (#1533). */
export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/** The room of one session's sockets, so ending a session reaches only them (#1533). */
export function sessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}
