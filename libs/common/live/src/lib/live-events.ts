/** The frame names of the live namespace: what a client sends, and what the server answers with (#1533). */
export enum LiveEvents {
  /**
   * Asks to follow a live topic, answered `topic:subscribed` or on `exception`, with the frame's correlation id. The
   * latest frame a socket sent about a live topic decides it, whatever order the server finishes them in, and an
   * unsubscribe never undoes a subscribe sent after it. A subscribe followed by a later subscribe or unsubscribe of the
   * same live topic may never be answered, or may be answered before the later frame takes effect, so a client settles
   * the live topic by its latest frame and ignores an answer to an earlier subscribe's correlation id.
   */
  Subscribe = 'subscribe',
  Unsubscribe = 'unsubscribe',
  /**
   * A short-lived notice to the others following a live topic the socket already follows, such as that its user is
   * typing: `{ topic, name, correlationId? }` (#1549). Never written to the database. Answered only when refused, on
   * `exception`. A client may send one every 3 seconds per live topic and name; each api process drops repeats sooner
   * than 2.5 seconds, so one sent through two of them may be relayed twice.
   */
  Signal = 'signal',
  Subscribed = 'topic:subscribed',
  Revoked = 'topic:revoked',
  State = 'topic:state',
  /**
   * Sent after the socket left the live topic's room because a re-check couldn't decide whether it may stay. The
   * client re-subscribes with backoff (#1534).
   */
  Unavailable = 'topic:unavailable',
}

/** The most live topics one socket follows at once (#1533). */
export const MAX_LIVE_TOPICS_PER_SOCKET = 200;

/** The longest live topic string a client may send, in characters (#1533). */
export const MAX_LIVE_TOPIC_LENGTH = 256;

/** The longest signal name a client may send, in characters (#1549). */
export const MAX_LIVE_SIGNAL_NAME_LENGTH = 64;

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

/** Tells a socket a re-check couldn't decide its access and it was taken out of the live topic's room (#1534). */
export interface LiveUnavailable {
  readonly code: string;
  readonly topic: string;
}

/**
 * The live namespace's name, what `@WebSocketGateway({ namespace })` takes (#1538).
 * The gateway, the sweep and the harness take it from here, so they can't drift.
 */
export const LIVE_NAMESPACE = 'live';

/**
 * The live namespace's path as socket.io names it, with the leading slash, which
 * is also what the emitter in the worker processes publishes to (#1538).
 */
export const LIVE_NAMESPACE_PATH = `/${LIVE_NAMESPACE}`;

/**
 * The Redis stream the api's adapter reads and the worker processes' emitter
 * writes (#1538). Both ends take it from here: a stream name that differed would
 * leave every frame from a worker unread.
 */
export const SOCKET_IO_STREAM = {
  maxLen: 10_000,
  name: 'socket.io',

  /**
   * How long an entry is kept before an api trims it, so the text a frame
   * carries does not stay in Redis (#1546). Long enough that no api is still
   * reading it.
   */
  retentionMs: 5 * 60_000,
} as const;

/** How often an api trims the stream's old entries (#1546). */
export const STREAM_TRIM_INTERVAL_MS = 5 * 60_000;
