/** The frame names of the live namespace: what a client sends, and what the server answers with (#1533). */
export enum LiveEvents {
  /**
   * Asks to follow a live topic, answered `topic:subscribed` or on `exception`, with the frame's correlation id. The
   * latest frame a socket sent about a live topic decides it, whatever order the server finishes them in: a subscribe
   * still pending when a later subscribe or unsubscribe of the same live topic arrives is never answered, so a client
   * settles it by the later frame, and an unsubscribe never undoes a subscribe sent after it.
   */
  Subscribe = 'subscribe',
  Unsubscribe = 'unsubscribe',
  Subscribed = 'topic:subscribed',
  Revoked = 'topic:revoked',
  State = 'topic:state',
}

/** The most live topics one socket follows at once (#1533). */
export const MAX_LIVE_TOPICS_PER_SOCKET = 200;

/** The longest live topic string a client may send, in characters (#1533). */
export const MAX_LIVE_TOPIC_LENGTH = 256;

/** What a live topic's frame carries: the live topic it belongs to and its payload (#1533). */
export interface LiveFrame<Data> {
  readonly data: Data;
  readonly topic: string;
}

/** The answer to a subscribe, carrying the live topic's state at the moment access was checked (#1533). */
export interface LiveSubscribed<State> {
  readonly correlationId: string;
  readonly state: State;
  readonly topic: string;
}

/**
 * Tells a socket the server took it out of a live topic's room, with the stable error code saying why. Defined here
 * with the frame names, and sent from #1534 (#1533).
 */
export interface LiveRevoked {
  readonly code: string;
  readonly topic: string;
}

/**
 * Tells a subscriber their state on a live topic changed without losing access, such as a chat going read-only.
 * Defined here with the frame names, and sent from #1534 (#1533).
 */
export interface LiveState<State> {
  readonly state: State;
  readonly topic: string;
}
