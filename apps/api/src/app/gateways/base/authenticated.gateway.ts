import { AuthService } from '@bge/auth';
import { describeDatabaseError } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { asDatabaseUnavailable, isI18nMessage, t } from '@bge/i18n';
import { sessionRoom, userRoom } from '@bge/live';
import { logFailure } from '@bge/logger';
import { PoliciesGuard } from '@bge/permissions';
import type { BaseClientData } from '@bge/shared';
import type { WsRefusalReason } from '@bge/utils';
import { buildWsClientData } from '@bge/utils';
import { HttpException, Logger, UseFilters, UseGuards } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayInit } from '@nestjs/websockets';
import { Http } from '@status/codes';
import type { Namespace, Socket } from 'socket.io';
import { WsConnectionRefusal, WsErrorFilter } from '../filters';
import { WsFrameScope, WsFrameScopeGuard } from './ws-frame-scope';
import { connectionCredential, WsSessionGuard } from './ws-session';
import { WsThrottlerGuard } from './ws-throttler.guard';
import { WsTranslator } from './ws-translator';

/**
 * Namespaces whose connections are already authenticated, so that gateways
 * sharing a namespace do not each authenticate every connection, and so that
 * {@link authenticatedNamespaces} can list them.
 *
 * Held strongly, since a `WeakSet` cannot be iterated. A namespace lives as
 * long as its server, so holding it leaks nothing in production. A spec that
 * closes its server leaves an empty namespace behind, which a sweep passes over
 * (#1537).
 */
const authenticated = new Set<Namespace>();

/**
 * Every namespace whose connections an {@link AuthenticatedGateway}
 * authenticates, for the periodic session sweep to walk (#1537). A snapshot: a
 * namespace added while a caller iterates it is not in the array.
 */
export function authenticatedNamespaces(): readonly Namespace[] {
  return [...authenticated];
}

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

  afterInit(namespace: Namespace): void {
    if (authenticated.has(namespace)) {
      return;
    }

    authenticated.add(namespace);
    namespace.use((client, next) => {
      void this.admit(client).then(next);
    });
  }

  /**
   * Closes a connection the handshake middleware never authenticated, which
   * happens only when a subclass overrides `afterInit` without calling the
   * base's. Left open, it would hear everything the namespace broadcasts.
   * Only this namespace's socket is closed: another namespace sharing the
   * connection was authenticated on its own (#1537).
   */
  handleConnection(client: Socket): void {
    const { userId, correlationId, actor }: Partial<BaseClientData> = client.data;
    if (!actor) {
      this.logger.error(`WS connection was never authenticated: socketId=${client.id}`);
      client.disconnect();
      return;
    }

    this.logger.log(`WS connected: socketId=${client.id} userId=${userId} correlationId=${correlationId}`);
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

    client.onAny((event, ...args) => {
      this.logger.debug(`[RAW EVENT] event=${event} args=${JSON.stringify(args)}`);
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
