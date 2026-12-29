/** `url` without its trailing slash, which an origin never has. */
export function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/**
 * The `Origin` header a page the server itself serves would send (#285). A
 * test's request sends none unless it is told to: only browsers add it.
 *
 * Every helper that builds a write takes the header from here, because the
 * server refuses a write that carries a cookie and no trusted `Origin`, on
 * better-auth's routes and the api's own alike (#1948). The refusal names an
 * origin, while the request looks well-formed to whoever wrote it.
 *
 * Sending it keeps the check armed. `DISABLE_ORIGIN_CHECK=true` for the suite
 * would switch off a security control in the tests meant to prove it works.
 * The e2e harness lists the base URL it gives the tests in `TRUSTED_ORIGINS`,
 * so that URL's origin is trusted with nothing to coordinate.
 */
export function originHeader(baseUrl: string): { readonly Origin: string } {
  return { Origin: trimTrailingSlash(baseUrl) };
}
