/**
 * Shape stored on `Socket.data` by the AuthenticatedGateway base class at the
 * handshake, and read by `WsActorScope` to open each frame's CLS scope.
 *
 * `actor` is narrowed to `UserActor` because Phase 1 only permits registered,
 * non-anonymous user sessions over WebSocket. Anonymous sessions are rejected
 * at handshake; API keys are not honored over WS. When either restriction
 * loosens, widen this type accordingly.
 */
export interface BaseClientData {
  readonly actor: {
    readonly kind: 'user';
    readonly userId: string;
  };

  readonly correlationId: string;

  /**
   * The catalog locale the connection's copy renders in: the user's stored
   * preference, then the handshake's `Accept-Language`, then the fallback.
   * Resolved once, at the handshake, so a changed preference applies from the
   * socket's next connection (#180).
   */
  readonly locale: string;

  /**
   * When the connection's session was created, in epoch milliseconds. A
   * user-wide end, such as a password change, ends only the sessions created
   * before it, so a socket signed in since stays open (#1535).
   */
  readonly sessionCreatedAt: number;

  /**
   * When the connection's session expires, in epoch milliseconds, as the
   * handshake read it. The socket reads its session again then, and closes if
   * it has ended (#1535).
   */
  readonly sessionExpiresAt: number;

  /**
   * The id of the session the connection authenticated with, which names the
   * room of that session's sockets, so ending the session can reach them
   * (#1533). Never its token: room names travel through the adapter's Redis
   * stream.
   */
  readonly sessionId: string;

  readonly userId: string;
}
