import type { SsrfRejectionReason } from '../interfaces/outbound-http-observer.interface';
import { SafeHttpError } from './safe-http-error';

/**
 * The destination failed the SSRF gauntlet — either during initial validation
 * or on a redirect hop (in which case `RedirectToDisallowedTargetError` wraps
 * this and is thrown instead).
 */
export class SsrfRejectionError extends SafeHttpError {
  readonly code = 'SSRF_REJECTION' as const;

  constructor(
    readonly host: string,
    readonly reason: SsrfRejectionReason,
    /** Resolved IP when DNS succeeded but the address failed validation. */
    readonly ip?: string,
  ) {
    super(`SSRF rejection (${reason}): ${host}${ip ? ` (resolved to ${ip})` : ''}`);
  }
}

/**
 * The supplied URL could not be parsed or used a non-`http(s)` scheme. This
 * is structural — no DNS or network activity occurred.
 */
export class InvalidRequestUrlError extends SafeHttpError {
  readonly code = 'INVALID_REQUEST_URL' as const;

  constructor(
    readonly url: string,
    readonly reason: 'parse-failure' | 'invalid-scheme',
    detail?: string,
  ) {
    super(`Invalid request URL (${reason}): ${url}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * The caller's own host rule (`SafeHttpRequestOptions.allowHost`) refused the
 * hostname or its port, before any address lookup. On a redirect hop
 * `RedirectToDisallowedTargetError` wraps this and is thrown instead (#1083).
 * Its code isn't `HOST_NOT_ALLOWED`, which names the api's inbound Host-header
 * refusal (#977): a log line keeps one name for one meaning.
 */
export class HostNotAllowedError extends SafeHttpError {
  readonly code = 'OUTBOUND_HOST_NOT_ALLOWED' as const;

  constructor(
    readonly host: string,
    /** The port the URL names, or its scheme's own. */
    readonly port: number,
  ) {
    super(`Host not allowed by the caller's rule: ${host}:${port}`);
  }
}

/**
 * An https URL answered with a redirect to http. Following it would put the
 * request and its answer on the wire in the clear, so it is refused for every
 * caller, before any address lookup. Only ever the `cause` of a
 * `RedirectToDisallowedTargetError` (#1331).
 */
export class RedirectSchemeDowngradeError extends SafeHttpError {
  readonly code = 'REDIRECT_SCHEME_DOWNGRADE' as const;

  constructor(readonly host: string) {
    super(`Redirect from https to http: ${host}`);
  }
}

/**
 * A `Location` header on a 3xx response pointed at a destination that failed
 * the SSRF gauntlet or the caller's host rule, or that left https for http.
 * The inner `cause` carries the underlying rejection.
 *
 * Common attack pattern: attacker registers `https://benign.example.com`
 * which responds with `Location: http://169.254.169.254/`. Initial URL
 * passes the gauntlet; the redirect hop is where the rejection bites.
 */
export class RedirectToDisallowedTargetError extends SafeHttpError {
  readonly code = 'REDIRECT_DENIED' as const;

  constructor(
    /** The URL that returned the redirect, which on a longer chain isn't the first one asked for. */
    readonly from: string,
    readonly to: string,
    override readonly cause: SsrfRejectionError | HostNotAllowedError | RedirectSchemeDowngradeError,
  ) {
    super(`Redirect from ${from} to disallowed target ${to}: ${cause.message}`);
  }
}

/**
 * Followed too many redirects. Configured per-request via
 * `SafeHttpRequestOptions.maxRedirects`, falling back to the admin policy
 * default. Independent of SSRF — this catches redirect loops.
 */
export class RedirectLimitExceededError extends SafeHttpError {
  readonly code = 'REDIRECT_LIMIT_EXCEEDED' as const;

  constructor(
    readonly url: string,
    readonly limit: number,
  ) {
    super(`Exceeded ${limit} redirect(s) starting from ${url}`);
  }
}

/**
 * The configured timeout elapsed before the response completed. Per-attempt;
 * retry policies re-arm the timeout on each attempt.
 */
export class RequestTimeoutError extends SafeHttpError {
  readonly code = 'REQUEST_TIMEOUT' as const;

  constructor(
    readonly url: string,
    readonly timeoutMs: number,
  ) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`);
  }
}

/**
 * Underlying network-level failure: connection refused, socket reset, TLS
 * handshake failure, DNS resolution failure, etc. The original error is
 * preserved on `cause` for diagnostics.
 *
 * Note: DNS failures encountered during the SSRF gauntlet surface as
 * `SsrfRejectionError` with reason `dns-failure`, not this — by the time
 * this error fires, the host had already passed validation and the failure
 * is in the actual request.
 */
export class OutboundNetworkError extends SafeHttpError {
  readonly code = 'OUTBOUND_NETWORK_ERROR' as const;

  constructor(
    readonly url: string,
    override readonly cause: Error,
  ) {
    super(`Network error reaching ${url}: ${cause.message}`);
  }
}

/**
 * The response body ran past the byte limit. Thrown by `request()` at its
 * 10 MiB ceiling and by `download()` at the caller's `maxBytes`. The limit is
 * a property of the target's answer, so this is never retried (#1094).
 */
export class ResponseTooLargeError extends SafeHttpError {
  readonly code = 'RESPONSE_TOO_LARGE' as const;

  constructor(
    readonly url: string,
    readonly limitBytes: number,
  ) {
    super(`Response from ${url} exceeded the ${limitBytes} byte limit`);
  }
}
