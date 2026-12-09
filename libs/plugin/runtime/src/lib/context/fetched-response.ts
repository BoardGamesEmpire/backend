import type { WireResponse } from '../separate-process/protocol';

/**
 * The Response a plugin's `http.fetch` resolves with, rebuilt from the
 * answer's fields (#1083). The server builds it in-process, and the plugin's
 * separate process (#197) builds it from the `WireResponse` the server sends
 * over the channel, so a plugin sees one shape in both execution modes.
 *
 * The child bundle imports this module, so it imports nothing but a type.
 */

/** Statuses whose Response may not carry a body, not even an empty one. */
const BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** What fetch reports of an answer and the Response constructor can't be given. */
interface FetchedFields {
  readonly redirected: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
}

export function toResponse(answer: WireResponse): Response {
  // The service joins a repeated header with a comma, and joined cookies
  // can't be split again, so they come from its own list (#1083).
  const headers = new Headers(answer.headers);
  headers.delete('set-cookie');
  for (const cookie of answer.setCookie) {
    headers.append('set-cookie', cookie);
  }

  // The constructor throws a RangeError for a status outside 200 to 599, and
  // some upstreams answer with one (999 for a refused request). It is built
  // with a status it accepts, and `asFetched` puts the real one on it.
  const constructible = answer.status >= 200 && answer.status <= 599;
  const body = BODILESS_STATUSES.has(answer.status) ? null : answer.body;
  const response = new Response(body, { status: constructible ? answer.status : 200, headers });

  return asFetched(response, {
    status: answer.status,
    statusText: answer.statusText,
    url: answer.url,
    redirected: answer.redirected,
  });
}

/**
 * Describes a Response for the channel. It reads the body, so the Response is
 * spent. `set-cookie` is left out of `headers` and each cookie goes in
 * `setCookie` by itself: a Headers read joins them, and joined cookies can't
 * be split again (#1083).
 */
export async function toWireResponse(response: Response): Promise<WireResponse> {
  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url,
    redirected: response.redirected,
    headers: withoutSetCookie(response.headers),
    setCookie: response.headers.getSetCookie(),
    body: response.body === null ? null : await response.arrayBuffer(),
  };
}

/**
 * `headers` as the list a `WireResponse` carries, with `set-cookie` left out:
 * the cookies travel in its `setCookie`, one by one, since joined cookies
 * can't be split again (#1083).
 */
export function withoutSetCookie(headers: Iterable<readonly [string, string]>): [string, string][] {
  return [...headers].filter(([name]) => name.toLowerCase() !== 'set-cookie').map(([name, value]) => [name, value]);
}

/**
 * Gives a built Response what fetch's own would carry: the status as it
 * arrived, whatever its range, the URL that answered and whether a redirect
 * led there. The constructor takes none of these, and a DataGateway driver
 * written against fetch reads them, to branch on a status or to resolve a
 * relative link against `response.url`. The reason phrase goes with them:
 * the constructor would take it, but throws on one it finds malformed, and
 * a driver reports it when a request fails (the IGDB driver's token request
 * does). They are set on the object itself, over the prototype's getters,
 * and `clone` is wrapped so a copy keeps them (#1083).
 */
function asFetched(response: Response, fields: FetchedFields): Response {
  return Object.defineProperties(response, {
    status: { value: fields.status, enumerable: true },
    statusText: { value: fields.statusText, enumerable: true },
    ok: { value: fields.status >= 200 && fields.status <= 299, enumerable: true },
    url: { value: fields.url, enumerable: true },
    redirected: { value: fields.redirected, enumerable: true },
    clone: { value: (): Response => asFetched(Response.prototype.clone.call(response), fields) },
  });
}
