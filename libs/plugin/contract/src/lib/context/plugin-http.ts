/**
 * One request a plugin makes through its HTTP client (#1083). Shaped like a
 * DataGateway driver's upstream request, so a data-gateway plugin can hand
 * its client to the driver as the driver's upstream fetch. This lib doesn't
 * import the gateway contract to say so: the shapes match structurally.
 */
export interface PluginHttpRequest {
  readonly body?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: 'GET' | 'POST';

  /** Aborts the request. */
  readonly signal?: AbortSignal;
}

/**
 * Outbound HTTP for a plugin, held to its plugin manifest's
 * `network.outboundDomains`, on the first URL and on every redirect, and
 * under the server's outbound HTTP policy (#1083). An entry that names a
 * server setting allows the host the setting holds at the time of the
 * request, so an admin's change needs no restart (#1293). An entry or a
 * setting that names a port allows that port only; one that names none allows
 * 80 and 443 (#1332).
 *
 * The client never asks for compression: the `Response` is built from the
 * bytes as they arrived. It carries what `fetch`'s own would: the status as
 * it arrived with its `statusText`, the `url` that answered, `redirected`,
 * and each `Set-Cookie` header by itself.
 *
 * A redirect to another origin (another declared host, port or scheme) goes
 * on without the request's `authorization`, `cookie` and
 * `proxy-authorization` headers, as with `fetch`. Any other header follows
 * every redirect, a key in a header of its own included. A redirect from
 * https to http is refused with `REDIRECT_DENIED` (#1331).
 */
export interface PluginHttp {
  /**
   * A property, not a method, so a plugin can hand it on by itself.
   *
   * Any HTTP status resolves. A request cancelled through its `signal`
   * rejects with the signal's reason, an `AbortError` unless the plugin gave
   * another, as with `fetch`. A request that fails rejects with an error
   * that carries a `code`, so a plugin can tell failures apart without
   * importing anything from the server, and names at most a hostname, never
   * the URL, which can carry a secret in its query (#1083):
   *  - `PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED`, with `hostname` and `port`: the
   *    request, or a redirect it was sent on, went to a host or a port that
   *    isn't among the plugin's outbound domains, a setting that holds no host
   *    yet included;
   *  - otherwise the outbound HTTP service's own code, such as
   *    `REQUEST_TIMEOUT`, `OUTBOUND_NETWORK_ERROR`, `SSRF_REJECTION` or
   *    `REDIRECT_DENIED`, with the `hostname` the plugin asked for, or
   *    `INVALID_REQUEST_URL` with a null `hostname` when the URL can't be
   *    parsed or names no host.
   */
  readonly fetch: (url: string, request: PluginHttpRequest) => Promise<Response>;
}
