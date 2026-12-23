import { API_KEY_HEADER } from '@bge/actor-context-transport';
import type { AuthService } from '@bge/auth';
import { isOperationalRequest } from '@bge/health';
import type { I18nPath } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { isTusDiscovery, isTusUploadPath, TUS_REQUEST_HEADERS } from '@bge/media';
import { Logger } from '@nestjs/common';
import type { CorsOptions, CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { Request } from 'express';
import type { HostCheck } from './host-check';
import { createRefusalLog, LOG_WINDOW_MS } from './refusal-log';

const REFUSAL_CODE = 'ORIGIN_NOT_ALLOWED';
const REFUSAL_MESSAGE_KEY: I18nPath = 'errors.origin.not_allowed';

/**
 * What a page may send. A browser preflights `If-Range` and any `Range` but
 * `bytes=a-` or `bytes=a-b`, so a download can resume cross-origin (#62).
 */
const ALLOWED_HEADERS: readonly string[] = [
  'Content-Type',
  'Authorization',
  'X-Requested-With',
  'Accept',
  'Range',
  'If-Range',
  API_KEY_HEADER,
];

/** A scheme, the longest name DNS allows and a port, and so the most of an origin worth logging. */
const MAX_LOGGED_ORIGIN_LENGTH = 267;

/** engine.io's hook on a handshake: it answers `/socket.io/` ahead of Express. */
export type AllowRequest = HostCheck['allowRequest'];

export interface OriginCheckDeps {
  readonly auth: Pick<AuthService, 'isTrustedHandshake' | 'isTrustedOrigin'>;
  readonly logger?: Pick<Logger, 'error' | 'warn'>;

  /** Renders a catalog key. This runs ahead of Nest's i18n, so no request locale exists. */
  readonly render: (key: I18nPath) => string;
}

export interface OriginCheck {
  /** Refuses a Socket.IO handshake a page on an untrusted origin opens. */
  readonly allowRequest: AllowRequest;

  /** For Socket.IO's polling transport, and the Express app's public listener. */
  readonly cors: CorsOptions;

  /**
   * For the Express app: {@link cors} on the public listener, and no CORS at
   * all on the operational one, which serves scrapers and probes, not pages
   * on other sites (#1507). A `TRUSTED_ORIGINS` entry grants the public api
   * only. The upload route also takes tus's headers (#62).
   */
  readonly httpCors: CorsOptionsDelegate<Request>;
}

/**
 * Which other origins' pages may use the api, over HTTP and Socket.IO (#1507).
 *
 * Both halves ask better-auth, so a page can call the api and open a socket
 * exactly when it could sign in: from `BETTER_AUTH_URL`'s own origin or one in
 * `TRUSTED_ORIGINS`.
 *
 * `cors` alone can't refuse a WebSocket, which browsers open to any site
 * without asking, so the handshake has a check of its own. It is refused in the
 * Host check's shape, and the origin logged the same way. A lookup that fails
 * counts as untrusted, but is logged as a failure and not as a refused origin.
 */
export function createOriginCheck({ auth, render, logger = new Logger('OriginCheck') }: OriginCheckDeps): OriginCheck {
  let renderedMessage: string | undefined;
  let failureLoggedAt: number | undefined;

  // Rendered once and kept, as the Host check's is: this path takes no session (#1507).
  const refusal = (): string => `${REFUSAL_CODE}: ${(renderedMessage ??= render(REFUSAL_MESSAGE_KEY))}`;

  const refusalLog = createRefusalLog({
    logger,
    refused: (origin) =>
      `Refused a socket from a page at '${origin}'. If that page is yours, add its address to TRUSTED_ORIGINS`,
    capReached: (max) => `Refused sockets from ${max} different origins. Others are not logged for up to an hour`,
  });

  // better-auth keeps a failed start, so once a lookup fails every later one
  // does too. Logged each time, the failure would flood the log (#1507).
  const logLookupFailure = (error: unknown): void => {
    const now = Date.now();
    if (failureLoggedAt !== undefined && now - failureLoggedAt < LOG_WINDOW_MS) {
      return;
    }

    failureLoggedAt = now;
    logFailure(logger, 'Could not look up whether an origin is trusted, so every other origin is refused', error);
  };

  /** The lookup's answer, or `undefined` when it failed. */
  const answerOf = async (lookup: Promise<boolean>): Promise<boolean | undefined> => {
    try {
      return await lookup;
    } catch (error) {
      logLookupFailure(error);
      return undefined;
    }
  };

  const cors: CorsOptions = {
    // An empty list, never `false`: on a falsy answer `cors` sets no header
    // at all, `Vary` included, and hands a preflight on to the routes (#1507).
    origin: async (origin, callback) => {
      const trusted = origin !== undefined && (await answerOf(auth.isTrustedOrigin(origin))) === true;
      callback(null, trusted ? origin : []);
    },
    credentials: true,
    methods: ['GET', 'PATCH', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: [...ALLOWED_HEADERS],
    // A browser shows a script only these, beyond the safelisted few. `Date`
    // lets a page measure its clock against the server's (#202), the two
    // `Retry-After` headers say how long a rate limit lasts, and the rest let
    // a download resume (#62).
    exposedHeaders: ['Date', 'Retry-After', 'X-Retry-After', 'Accept-Ranges', 'Content-Range', 'ETag'],
  };

  // A browser's preflight for a tus upload asks to send tus's headers. A
  // discovery request gets its CORS headers here too, and is passed on for
  // `createTusDiscovery`, where any other OPTIONS request is answered here (#62).
  const publicCors = (req: Request): CorsOptions =>
    isTusUploadPath(req.path)
      ? {
          ...cors,
          allowedHeaders: [...ALLOWED_HEADERS, ...TUS_REQUEST_HEADERS],
          preflightContinue: isTusDiscovery(req),
        }
      : cors;

  // `false` here is meant: no header at all, and no trust lookup, so nothing
  // on the operational port waits on better-auth's start either (#1507).
  const noCors: CorsOptions = { origin: false };

  return {
    allowRequest: async (req, callback) => {
      const trusted = await answerOf(auth.isTrustedHandshake(req.headers));
      if (trusted) {
        callback(undefined, true);
        return;
      }

      // Only an origin that was looked up is named: after a failed lookup, the
      // advice to add it could be wrong (#1507).
      if (trusted === false) {
        refusalLog(String(req.headers.origin).slice(0, MAX_LOGGED_ORIGIN_LENGTH));
      }

      callback(refusal(), false);
    },

    cors,
    httpCors: (req, callback) => callback(null, isOperationalRequest(req) ? noCors : publicCors(req)),
  };
}

/** Runs each check in turn. The first refusal answers, and the checks after it don't run. */
export function allOf(...checks: readonly AllowRequest[]): AllowRequest {
  const [first, ...rest] = checks;

  return (req, callback) => {
    if (!first) {
      callback(undefined, true);
      return;
    }

    first(req, (message, success) => {
      if (success) {
        allOf(...rest)(req, callback);
        return;
      }

      callback(message, false);
    });
  };
}
