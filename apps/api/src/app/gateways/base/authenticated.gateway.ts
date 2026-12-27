import type { SessionEnding } from '@bge/auth';
import { AuthService } from '@bge/auth';
import { describeDatabaseError } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { asDatabaseUnavailable, isI18nMessage, t } from '@bge/i18n';
import { sessionRoom, userRoom } from '@bge/live';
import { describeThrown, logFailure } from '@bge/logger';
import { PoliciesGuard } from '@bge/permissions';
import type { BaseClientData } from '@bge/shared';
import type { WsRefusalReason } from '@bge/utils';
import { buildWsClientData } from '@bge/utils';
import { HttpException, Logger, UseFilters, UseGuards } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayInit } from '@nestjs/websockets';
import { Http } from '@status/codes';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { isRefused, refuseSocket, WsConnectionRefusal, WsErrorFilter, wsErrorPayload } from '../filters';
import { RecentEndings, SESSION_ENDED_EVENT, sessionEndingSchema, socketsEnding } from './session-endings';
import { WsFrameScope, WsFrameScopeGuard } from './ws-frame-scope';
import { connectionCredential, WsSessionGuard } from './ws-session';
import { WsThrottlerGuard } from './ws-throttler.guard';
import { WsTranslator } from './ws-translator';

/** What an authenticated namespace does when a session ends (#1535). */
interface SessionEnds {
  /** Closes the namespace's sockets, on this process, whose session `ending` ends. */
  readonly end: (ending: SessionEnding) => void;

  /** The endings the namespace handled lately, to refuse a socket of one as it connects. */
  readonly recent: RecentEndings;
}

/**
 * Namespaces whose connections are already authenticated, so that gateways
 * sharing a namespace do not each authenticate every connection, and so that
 * {@link authenticatedNamespaces} can list them, each with what it does when a
 * session ends (#1535).
 *
 * Held strongly, since a `WeakMap` cannot be iterated. A namespace lives as
 * long as its server, so holding it leaks nothing in production. A spec that
 * closes its server leaves an empty namespace behind, which a sweep, and a
 * session's end, passes over (#1537).
 */
const authenticated = new Map<Namespace, SessionEnds>();

/**
 * Every namespace whose connections an {@link AuthenticatedGateway}
 * authenticates, for the periodic session sweep to walk (#1537). A snapshot: a
 * namespace added while a caller iterates it is not in the array.
 */
export function authenticatedNamespaces(): readonly Namespace[] {
  return [...authenticated.keys()];
}

const sessionEndsLogger = new Logger('SessionEnds');

/** Set once the adapter has refused to tell the other api processes of a session's end, which is logged once. */
let peersUnreachableLogged = false;

/**
 * Ends `ending`'s sockets on every authenticated namespace of this process,
 * and tells the other api processes, so that each ends its own (#1535).
 *
 * A socket of the ended session is told so and closed, with the 401
 * `WsSessionGuard` refuses a frame with; one still connecting is refused as it
 * connects. The other api processes are told through the adapter, on each
 * namespace, and each ends that namespace's sockets alone. The in-memory
 * adapter of a single process has no other process to tell.
 */
export function endSessionOnEveryNamespace(ending: SessionEnding): void {
  for (const [namespace, { end }] of authenticated) {
    try {
      end(ending);
    } catch (error) {
      logFailure(sessionEndsLogger, `Could not close the sockets of an ended session on ${namespace.name}`, error);
    }

    tellPeers(namespace, ending);
  }
}

/**
 * Sends `ending` to the other api processes on `namespace`. The adapter is
 * called directly, as the namespace's `serverSideEmit` does, because the
 * namespace drops what it returns: a cluster adapter that writes to Redis
 * returns a promise, which would otherwise reject unhandled. The streams
 * adapter the api runs returns one that resolves at once, and drops the
 * `PUBLISH` it starts, which `RedisIoAdapter` makes resolve when Redis
 * refuses it. Never throws.
 */
function tellPeers(namespace: Namespace, ending: SessionEnding): void {
  try {
    void Promise.resolve(namespace.adapter.serverSideEmit([SESSION_ENDED_EVENT, ending])).catch((error: unknown) =>
      sessionEndsLogger.warn(
        `Could not tell the other api processes that a session ended on ${namespace.name}; the live sweep closes their sockets: ${describeThrown(error)}`,
      ),
    );
  } catch (error) {
    if (!peersUnreachableLogged) {
      peersUnreachableLogged = true;
      sessionEndsLogger.debug(
        `The adapter refused to tell the other api processes that a session ended, which is logged once: ${describeThrown(error)}`,
      );
    }
  }
}

/**
 * The longest delay `setTimeout` takes. A longer one overflows and fires at
 * once, so a session that expires later is read again after this long, and
 * its timer armed again (#1535).
 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** How much of a packet's event name, which the client picks, a log line keeps (#608). */
const MAX_LOGGED_EVENT_NAME_LENGTH = 64;

/** Each socket's expiry timer, replaced each time it is armed again (#1535). */
const expiryTimers = new WeakMap<Socket, NodeJS.Timeout>();

/**
 * What marks each accepted socket's handshake finished in its namespace's
 * {@link RecentEndings}, once `handleConnection` has checked it (#1535).
 */
const handshakesRunning = new WeakMap<Socket, () => void>();

/** What the client is told for each session `buildWsClientData` refuses. */
const REFUSAL_KEYS: Record<WsRefusalReason, I18nPath> = {
  'no-user': 'errors.auth.session_unresolved',
  anonymous: 'errors.auth.anonymous_not_permitted',
  impersonated: 'errors.auth.impersonated_session',
};

/**
 * A connection the handshake refuses, with the catalog key that says why. It
 * becomes a {@link WsConnectionRefusal} once rendered in the handshake's
 * locale.
 */
class HandshakeRefusal extends Error {
  constructor(
    readonly statusCode: number,
    readonly marker: I18nMessage,
  ) {
    super(marker.key);
    this.name = HandshakeRefusal.name;
  }
}

/**
 * Authenticates a gateway's connections at the handshake, runs each of their
 * frames as the connection's actor, and answers every refusal in the #426
 * envelope.
 *
 * The connection is authenticated in namespace middleware, which socket.io
 * runs before it accepts the connection. Nest does not await
 * `handleConnection`, so authenticating there left a window in which a
 * client's first frames ran with no actor (#427). A client cannot send a frame
 * before it is accepted, so the middleware leaves no window. A refusal reaches
 * the client as its `connect_error`, with the envelope as its `data`.
 *
 * A connection authenticates with one credential, from whichever channel
 * carries it ({@link connectionCredential}), and every frame is checked
 * against that same credential (#511). A cookie is accepted only from a
 * trusted origin: the browser attaches it to a socket any page opens, so
 * without the check another site could connect as the user and read what the
 * socket hears.
 *
 * The middleware also resolves the connection's locale, which every frame's
 * scope then carries (#180). A refusal renders in the handshake's
 * `Accept-Language` alone, since there is no user to consult yet.
 *
 * Each frame then runs inside its connection's actor scope with that actor's
 * abilities primed ({@link WsFrameScope}), so guards, the handler and the
 * exception filter read the actor as they do over HTTP (#498).
 *
 * The guards and filter are bound here, not on each gateway: the app-wide
 * guards step aside on a frame, and no app-wide filter runs on one, so a
 * gateway that left them out would go on serving a revoked session, ignore
 * `@CheckPolicies`, and answer in Nest's default shape, and nothing would
 * fail. Nest reads a class's enhancers
 * from its parents too. The throttler comes first, as it does over HTTP, so a
 * flood of frames costs a counter each and no session lookup (#510). The
 * session guard comes next, so a frame whose session has ended is refused
 * before its abilities are looked up, and the scope guard primes them before
 * `PoliciesGuard` reads them.
 *
 * A socket is closed as its session ends, not only at its next frame (#1535):
 * on the session storage's word, through {@link endSessionOnEveryNamespace},
 * or, for a session that expired with no word, when its expiry timer reads
 * the session again.
 */
@UseGuards(WsThrottlerGuard, WsSessionGuard, WsFrameScopeGuard, PoliciesGuard)
@UseFilters(WsErrorFilter)
export abstract class AuthenticatedGateway implements OnGatewayInit, OnGatewayConnection {
  protected abstract readonly logger: Logger;

  constructor(
    protected readonly authService: AuthService,
    private readonly frameScope: WsFrameScope,
    protected readonly translator: WsTranslator,
  ) {}

  /**
   * Authenticates each of the namespace's connections, and closes its sockets
   * whose session ends, whether this api process saw the end or another one did
   * (#1535). Only the first gateway on a namespace registers either.
   */
  afterInit(namespace: Namespace): void {
    if (authenticated.has(namespace)) {
      return;
    }

    const recent = new RecentEndings();
    const end = (ending: SessionEnding): void => {
      recent.remember(ending);
      for (const client of socketsEnding(namespace, ending)) {
        this.closeEndedSession(client);
      }
    };

    authenticated.set(namespace, { end, recent });
    namespace.use((client, next) => {
      // Marked from before the session is read until `handleConnection` checks the socket against the ends,
      // so none it must be refused for is forgotten first. A refused handshake, or one whose connection closes
      // before socket.io accepts it, never reaches `handleConnection`, so each of those finishes it too.
      const finish = recent.handshake();
      const finished = (): void => {
        finish();
        client.conn.off('close', finished);
      };

      client.conn.once('close', finished);

      void this.admit(client).then((refusal) => {
        if (refusal) {
          finished();
        } else {
          handshakesRunning.set(client, finished);
        }

        next(refusal);
      });
    });

    // Armed once the socket is accepted, not in the middleware: a socket that never connects never disconnects
    // either, and would keep its timer, and itself, until the session expired.
    namespace.on('connection', (client: Socket) => {
      const { sessionExpiresAt }: Partial<BaseClientData> = client.data;
      if (sessionExpiresAt !== undefined) {
        this.armExpiry(client, sessionExpiresAt);
      }
    });

    // Another api process saw the session end. It reached this one through the adapter's Redis stream, so it is
    // parsed first, and it goes no further: each process tells the others only what it saw itself.
    namespace.on(SESSION_ENDED_EVENT, (payload: unknown) => {
      const parsed = sessionEndingSchema.safeParse(payload);
      if (!parsed.success) {
        this.logger.warn(
          `Dropped a ${SESSION_ENDED_EVENT} message on ${namespace.name} that fails its schema: ${z.prettifyError(parsed.error)}`,
        );
        return;
      }

      end(parsed.data);
    });
  }

  /**
   * Closes a connection the handshake middleware never authenticated, which
   * happens only when a subclass overrides `afterInit` without calling the
   * base's. Left open, it would hear everything the namespace broadcasts.
   * Only this namespace's socket is closed: another namespace sharing the
   * connection was authenticated on its own (#1537).
   *
   * Also closes a socket whose session ended during its handshake: after the
   * handshake read the session, and before the socket was accepted, where an
   * end finds it in no room, or in its rooms but not yet among the
   * namespace's sockets. The namespace remembers
   * each end for a moment, by session and by user, to refuse it here, and
   * for as long as a handshake that began before it runs (#1535).
   * A socket already being closed, as by another gateway on the same
   * namespace, is passed over without a word.
   */
  handleConnection(client: Socket): void {
    const { userId, correlationId, actor }: Partial<BaseClientData> = client.data;
    if (!actor) {
      this.logger.error(`WS connection was never authenticated: socketId=${client.id}`);
      client.disconnect();
      return;
    }

    const ended = authenticated.get(client.nsp)?.recent.ends(client.data) ?? false;
    handshakesRunning.get(client)?.();
    handshakesRunning.delete(client);

    if (isRefused(client)) {
      return;
    }

    if (ended) {
      this.closeEndedSession(client);
      return;
    }

    this.logger.log(`WS connected: socketId=${client.id} userId=${userId} correlationId=${correlationId}`);
  }

  /**
   * Tells a socket its session has ended and closes it, as the live sweep and
   * `WsErrorFilter` answer the 401 `WsSessionGuard` refuses a frame with: the
   * same copy, in the connection's locale (#1535). A socket that has
   * disconnected, or that is already being refused, whatever refused it, is
   * sent nothing: `refuseSocket` refuses a socket once.
   */
  private closeEndedSession(client: Socket): void {
    if (!client.connected || isRefused(client)) {
      return;
    }

    const { userId }: Partial<BaseClientData> = client.data;
    this.logger.log(`Closing a socket whose session has ended: socketId=${client.id} userId=${userId}`);

    const message = this.translator.forClient(client, t('errors.auth.session_invalid'));
    void refuseSocket(client, wsErrorPayload(Http.Unauthorized, message)).catch((error: unknown) =>
      logFailure(this.logger, `Could not close a socket whose session has ended: socketId=${client.id}`, error),
    );
  }

  /**
   * Reads the socket's session again once it expires, at `expiresAt` in epoch
   * milliseconds, and closes the socket if it has ended (#1535). An expired
   * session has no hook to announce it, and the live sweep may not reach it
   * for minutes.
   *
   * Arming again replaces the socket's timer, and the one disconnect listener
   * registered the first time clears whichever is current. A socket that
   * disconnected while its session was read again is armed no more: its
   * listener has already run, and a new timer would hold it until the session
   * expired. The timer holds the process open for no socket.
   */
  private armExpiry(client: Socket, expiresAt: number): void {
    if (!client.connected) {
      return;
    }

    const delay = Math.min(Math.max(expiresAt - Date.now(), 0), MAX_TIMER_DELAY_MS);
    const armedBefore = expiryTimers.has(client);
    const timer = setTimeout(() => {
      void this.checkExpiry(client).catch((error: unknown) =>
        logFailure(this.logger, `Could not check an expired session: socketId=${client.id}`, error),
      );
    }, delay);

    timer.unref();
    expiryTimers.set(client, timer);
    if (!armedBefore) {
      client.once('disconnect', () => clearTimeout(expiryTimers.get(client)));
    }
  }

  /**
   * Reads the socket's session again, through the credential its connection
   * authenticated with, from the session store and without extending it, as
   * the live sweep does. A session that has ended, or is no longer the
   * socket's, or whose expiry wasn't extended, closes the socket; one that was
   * extended arms the timer again for its new expiry. A read that fails keeps
   * the socket, which the live sweep reads again.
   */
  private async checkExpiry(client: Socket): Promise<void> {
    if (!client.connected) {
      return;
    }

    const { sessionId, userId }: Partial<BaseClientData> = client.data;
    const credential = connectionCredential(client.handshake);
    let session: Awaited<ReturnType<AuthService['getSessionFromHeaders']>> = null;
    if (credential) {
      try {
        session = await this.authService.getSessionFromHeaders(credential.headers, {
          disableCookieCache: true,
          disableRefresh: true,
        });
      } catch (error) {
        this.logger.warn(
          `Could not read the session of a socket whose session expired; the live sweep reads it again: socketId=${client.id} userId=${userId}: ${describeThrown(error)}`,
        );
        return;
      }
    }

    const expiresAt =
      this.authService.isValidSession(session) && session.session.id === sessionId
        ? session.session.expiresAt.getTime()
        : undefined;
    if (expiresAt !== undefined && expiresAt > Date.now()) {
      this.armExpiry(client, expiresAt);
      return;
    }

    this.closeEndedSession(client);
  }

  /**
   * Resolves once the connection is authenticated, or with what it is refused
   * with. Never rejects, since neither the locale lookup nor the rendering of a
   * refusal throws, so the middleware always answers the connection.
   */
  private async admit(client: Socket): Promise<WsConnectionRefusal | undefined> {
    try {
      await this.authenticate(client);
      return undefined;
    } catch (error) {
      return this.refusalFor(client, error);
    }
  }

  private async authenticate(client: Socket): Promise<void> {
    const credential = connectionCredential(client.handshake);
    this.logger.log(`WS connection attempt: socketId=${client.id} credential=${credential?.channel ?? 'absent'}`);

    if (!credential) {
      this.logger.warn(`Unauthorized WS connection attempt: socketId=${client.id}`);
      throw new HandshakeRefusal(Http.Unauthorized, t('errors.auth.no_token'));
    }

    const { headers } = client.handshake;
    if (credential.channel === 'cookie' && !(await this.authService.isTrustedCookieRequest(headers))) {
      this.logger.warn(
        `WS connection refused (untrusted origin): socketId=${client.id} origin=${headers.origin ?? 'absent'}`,
      );
      throw new HandshakeRefusal(Http.Forbidden, t('errors.auth.untrusted_origin'));
    }

    const session = await this.authService.getSessionFromHeaders(credential.headers);
    if (!this.authService.isValidSession(session)) {
      this.logger.warn(`Invalid session for WS connection: socketId=${client.id}`);
      throw new HandshakeRefusal(Http.Unauthorized, t('errors.auth.session_invalid'));
    }

    // The refusal reason comes back discriminated so the log and the
    // client-facing error both name the actual rule (#408) — an impersonated
    // session and an anonymous one are not interchangeable.
    const outcome = buildWsClientData(session, client.handshake.headers);
    if (!outcome.ok) {
      const detail = outcome.detail ? ` ${outcome.detail}` : '';
      this.logger.warn(`WS connection refused (${outcome.reason}): socketId=${client.id}${detail}`);
      throw new HandshakeRefusal(Http.Forbidden, t(REFUSAL_KEYS[outcome.reason]));
    }

    const locale = await this.translator.localeOf(client, outcome.data.userId);
    client.data = { ...outcome.data, locale } satisfies BaseClientData;

    // Every namespace's sockets join their user's and their session's rooms,
    // so a change to either reaches each of them, whatever namespace it is on
    // (#1533). Joined here, past every refusal and before the connection is
    // accepted, so a socket is in both before its first frame. The session's
    // room is named by its id, never its token, which the adapter would carry
    // through Redis.
    await client.join([userRoom(outcome.data.userId), sessionRoom(outcome.data.sessionId)]);
    this.frameScope.bind(client);

    // Every packet reaches this listener, before any guard and whether or not a
    // handler takes it, so it logs the event name alone. A binary packet can
    // name one attachment many times, and serializing its payload could
    // exhaust the heap (#608). The client picks the name, so it is cut short.
    client.onAny((event: unknown) => {
      this.logger.debug(`WebSocket packet: event=${String(event).slice(0, MAX_LOGGED_EVENT_NAME_LENGTH)}`);
    });
  }

  /**
   * A refusal goes to the client rendered in the handshake's locale, and so
   * does an HTTP exception carrying a catalog key, such as the 503
   * `AuthService` answers when the session store cannot be read (#640). A
   * structured exception's other fields, its stable `code` among them, go
   * with it, as they do over HTTP. A database outage is logged and answered
   * the same way, as 503 `DATABASE_UNAVAILABLE` (#1172).
   * Anything else means the session could not be checked at all: it is
   * logged, and the client is refused with a 500 that says nothing about why,
   * in the catalog copy the HTTP 500 carries, rendered in the handshake's
   * locale (#527).
   */
  private async refusalFor(client: Socket, error: unknown): Promise<WsConnectionRefusal> {
    if (error instanceof HandshakeRefusal) {
      const locale = await this.translator.localeOf(client);

      return new WsConnectionRefusal(error.statusCode, this.translator.translate(locale, error.marker));
    }

    const marked = error instanceof HttpException ? markedBody(error.getResponse()) : undefined;
    if (error instanceof HttpException && marked) {
      this.logger.warn(`WS connection refused (${error.getStatus()}): socketId=${client.id}`);
      const locale = await this.translator.localeOf(client);

      return new WsConnectionRefusal(
        error.getStatus(),
        this.translator.translate(locale, marked.marker),
        marked.fields,
      );
    }

    // Asked only of what isn't an HTTP exception: one keeps its own answer even
    // when its cause is a driver error, as over HTTP (#1172).
    const outage = error instanceof HttpException ? undefined : asDatabaseUnavailable(error);
    const outageBody = outage && markedBody(outage.getResponse());
    if (outage && outageBody) {
      // Nest's `(message, stack)` form: nestjs-pino drops an `Error` argument.
      const { message, stack } = error instanceof Error ? error : { message: String(error), stack: undefined };
      this.logger.error(
        `WS connection refused, database unavailable: socketId=${client.id}: ${message} (${describeDatabaseError(error)})`,
        stack,
      );
      const locale = await this.translator.localeOf(client);

      return new WsConnectionRefusal(
        outage.getStatus(),
        this.translator.translate(locale, outageBody.marker),
        outageBody.fields,
      );
    }

    logFailure(this.logger, `WS connection failed: socketId=${client.id}`, error);
    const locale = await this.translator.localeOf(client);

    return new WsConnectionRefusal(
      Http.InternalServerError,
      this.translator.translate(locale, t('errors.request.failed')),
    );
  }
}

/**
 * An exception body's catalog key and the fields beside it, in the two shapes
 * `translateException` renders: the body is the marker, or an object whose
 * `message` is one.
 */
function markedBody(body: unknown): { fields: Record<string, unknown>; marker: I18nMessage } | undefined {
  if (isI18nMessage(body)) {
    return { marker: body, fields: {} };
  }

  if (body !== null && typeof body === 'object' && 'message' in body) {
    const { message, ...fields } = body;
    if (isI18nMessage(message)) {
      return { marker: message, fields };
    }
  }

  return undefined;
}
