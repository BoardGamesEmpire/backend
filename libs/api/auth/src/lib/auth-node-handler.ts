import type { I18nPath } from '@bge/i18n';
import { Logger } from '@nestjs/common';
import { getRequest, setResponse } from 'better-call/node';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthRequestHandler } from './auth-request-handler';
import { coded, markBodyCutOff } from './auth-request-handler';

export interface AuthNodeHandlerOptions {
  /** The most bytes of a request body read, beyond which the request is refused. */
  readonly maxBodyBytes: number;

  /** The origin every request's URL is built on: the one the api is configured to be reached at. */
  readonly origin: string;

  /** Renders a refusal's catalog key. */
  readonly render: (key: I18nPath) => string;
}

const EXPOSE_HEADERS = 'access-control-expose-headers';

/** The stable code a request whose body is over the limit carries (#1057). */
const REQUEST_TOO_LARGE = 'REQUEST_TOO_LARGE';

/** The stable code a request carries when no fetch `Request` can be built from it. */
const BAD_REQUEST = 'BAD_REQUEST';

/**
 * Serves `/api/auth/*` from node's request and response, as better-auth's
 * `toNodeHandler` does, with a limit on the body (#1057).
 *
 * better-auth's `toNodeHandler` reads every body with no limit (better-call
 * 1.4.4; still so in 1.4.5 and 2.0.6), so anyone, signed in or not, could
 * make the server hold an arbitrarily large body in memory. Here:
 *
 * - **A body that declares more than the limit is refused unread.** better-
 *   call's `getRequest` would throw on it, outside any handler, and Express
 *   would answer a bare 500.
 * - **Every other body better-call reads is read with the limit set,** so a
 *   chunked body is cut off as it grows past the limit, and the bytes it
 *   received are counted here. A request whose body passed the limit is
 *   refused in place of whatever the route answered. A cut-off read fails
 *   before the route runs, where better-call parses the body, or inside it,
 *   where the route reads the body itself, as app sign-in's token route does,
 *   and can answer 400; either way nothing was changed. The count doesn't
 *   depend on how the route surfaces it, nor on better-call's wording.
 * - **A body better-call doesn't read is not counted:** a GET's or HEAD's, or
 *   one with no `content-type`. The route answers without it, and node
 *   discards it once the answer is sent.
 * - **A route that answers before it reads the body keeps its answer,** as
 *   better-auth's router does for an unknown path, or its `onRequest` checks
 *   for a refusal. The route answered without the body, so its answer stands
 *   however much of the body arrives after it. better-call has queued the
 *   first chunk by then and paused the request for a reader that never comes,
 *   which would hold the connection, and the client's next request on it,
 *   until the request timeout. So better-call's listener is taken off once
 *   the route has answered, and node reads the rest and discards it (#1197).
 *
 * The refusal is 413 `REQUEST_TOO_LARGE` with a plain-language message. It
 * keeps the connection, and node reads the rest of the body and discards it,
 * so no more of it is held. Closing instead would leave the client writing to
 * a closed socket, whose reset can throw away the refusal before the client
 * reads it.
 *
 * An answer's `Access-Control-Expose-Headers` is added to the one CORS set,
 * where `toNodeHandler` would replace it (#1507).
 *
 * better-auth routes on the path of the request's URL, so the URL is built on
 * the configured origin and never on `Host` or `X-Forwarded-Proto`, where
 * `toNodeHandler` puts both in front of the path unchecked: a client could
 * write a path into either and have better-auth run a route other than the
 * one Express matched (#1947). better-auth reads its own origin from its
 * `baseURL`, so nothing needs the client's.
 *
 * A request the fetch API can't express, such as a TRACE, is answered 400
 * `BAD_REQUEST`, where Express would answer an uncoded 500.
 */
export function createAuthNodeHandler(
  handler: AuthRequestHandler,
  options: AuthNodeHandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const logger = new Logger('AuthNodeHandler');
  const tooLarge = () => coded(413, REQUEST_TOO_LARGE, options.render('errors.request.too_large'));

  const refuse = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // A cut-off read leaves the request paused, which would stall the client.
    request.resume();
    await setResponse(response, tooLarge());
  };

  return async (request, response) => {
    if (Number(request.headers['content-length']) > options.maxBodyBytes) {
      return refuse(request, response);
    }

    let authRequest: Request;
    try {
      authRequest = getRequest({ request, base: options.origin, bodySizeLimit: options.maxBodyBytes });
    } catch (error) {
      logger.warn(
        `Refused a request that can't be passed to better-auth: ${error instanceof Error ? error.message : error}`,
      );
      request.resume();

      return setResponse(response, coded(400, BAD_REQUEST, options.render('errors.auth.bad_request')));
    }

    // Counted only when better-call reads the body: it gives the request one
    // then, its reader attached in this same tick, before node emits a chunk.
    let received = 0;
    if (authRequest.body) {
      request.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > options.maxBodyBytes) {
          markBodyCutOff(authRequest);
        }
      });
    }

    let answer: Response;
    try {
      answer = await handler(authRequest);
    } catch (error) {
      // The api's handler answers every throw itself; a handler that lets a
      // cut-off read escape is still refused for the body.
      if (received > options.maxBodyBytes) {
        return refuse(request, response);
      }

      throw error;
    } finally {
      if (authRequest.body) {
        discardRest(request);
      }
    }

    if (received > options.maxBodyBytes) {
      await answer.body?.cancel();

      return refuse(request, response);
    }

    keepExposedHeaders(response, answer);
    await setResponse(response, answer);
  };
}

/**
 * Has node read what is left of a body the route is done with, and drop it
 * (#1197). The `data` listeners go first, better-call's and the count here:
 * better-call's would pause the request again on the next chunk it queued.
 * Cancelling the body's stream instead would destroy the socket, perhaps
 * before the client reads the answer.
 */
function discardRest(request: IncomingMessage): void {
  request.removeAllListeners('data');
  request.resume();
}

/**
 * Adds the headers CORS has already exposed on `response` to the ones `answer`
 * exposes (#1507). better-auth's bearer plugin exposes its token header on an
 * answer that starts a session, and better-call's `setResponse` replaces a
 * header already set, so a page on another origin couldn't read `Date` there
 * (#202).
 */
function keepExposedHeaders(response: ServerResponse, answer: Response): void {
  const already = response.getHeader(EXPOSE_HEADERS);
  const added = answer.headers.get(EXPOSE_HEADERS);
  if (already === undefined || added === null) {
    return;
  }

  const byName = new Map<string, string>();
  for (const name of `${already},${added}`.split(',').map((listed) => listed.trim())) {
    if (name !== '' && !byName.has(name.toLowerCase())) {
      byName.set(name.toLowerCase(), name);
    }
  }

  answer.headers.set(EXPOSE_HEADERS, [...byName.values()].join(', '));
}
