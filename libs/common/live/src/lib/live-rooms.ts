/**
 * The socket.io room every subscriber of one live topic joins (#1533). The
 * whole live topic string names it, so two live topic types can't share a room.
 */
export function liveTopicRoom(topic: string): string {
  return `topic:${topic}`;
}

/** The room of every socket a user has open, so a user-wide change reaches all of them (#1533). */
export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/** The room of one session's sockets, so ending a session reaches only them (#1533). */
export function sessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}
