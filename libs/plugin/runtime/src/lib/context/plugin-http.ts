import { PluginActivityCounter } from '@bge/database';
import type { SafeHttpResponse, SecureHttpService, SsrfRejectionReason } from '@bge/secure-http';
import {
  canonicalHostname,
  HostNotAllowedError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  SafeHttpError,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { PluginHttp, PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import type { PluginActivityRefusal, PluginActivitySample } from '../activity/plugin-activity.types';
import {
  PluginHttpRequestFailedError,
  PluginOutboundDomainNotDeclaredError,
  PluginOutboundDomainsNotSupportedError,
} from './context.errors';
import { createRefusalLog } from './refusal-log';

/**
 * Logs each refusal with the host it refused (#67). The counts keep only the
 * refusal's reason, so a refused host never reaches the database or OTel;
 * this log is the one place a server admin can see where a plugin tried to go.
 * Each reason and host is logged once per plugin, so a plugin retrying a
 * refused host can't flood the log.
 */
const logger = new Logger('PluginHttp');

/** Statuses whose Response may not carry a body, not even an empty one. */
const BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Whether each SsrfRejectionError reason is the outbound HTTP policy refusing
 * an address (#67). Every reason is spelled out, so a reason secure-http adds
 * later is a compile error here, not a silent count.
 *
 * secure-http reports a DNS failure as an SsrfRejectionError too
 * (`dns-failure`), and the scheme and URL reasons are about the request, not
 * the policy, so each of those counts as a failed outbound call. A
 * `dns-failure` on a redirect is labelled with the declared host of the URL
 * the plugin asked for, not the redirect's target.
 */
const IS_OUTBOUND_HTTP_POLICY_REASON: Readonly<Record<SsrfRejectionReason, boolean>> = {
  'admin-blocklist': true,
  'dns-failure': false,
  'invalid-scheme': false,
  'invalid-url': false,
  'ipv4-mapped-evasion': true,
  'permanent-blocklist': true,
  'private-range': true,
};

/**
 * Builds a plugin's HTTP client (#1083): every request goes through the
 * server's `SecureHttpService`, so the outbound HTTP policy applies, and the
 * service asks `allowHost` on the first URL and on every redirect, so the
 * plugin is held to the hosts its plugin manifest declares wherever a
 * redirect sends it.
 *
 * Each fetch hands `record` one sample for plugin activity (#67): an
 * `OutboundCall` labelled with the canonical declared host, or a `Refusal`
 * with a fixed reason. A redirect refused mid-chain hands it both: the first
 * request did leave, so it counts as a failed outbound call too. A request
 * the plugin cancelled counts as an outbound call that didn't fail: the
 * plugin chose to stop it, and the host didn't let it down. Counting never
 * changes what the plugin sees. A timeout is a failed call even when the
 * plugin cancelled before it heard of it.
 */
export function buildPluginHttp(
  slug: string,
  pluginId: string,
  installedAt: Date,
  outboundDomains: readonly string[] | 'configured',
  secureHttp: Pick<SecureHttpService, 'request'>,
  record: (sample: PluginActivitySample) => void,
): PluginHttp {
  const logRefusal = createRefusalLog(slug, (line) => logger.warn(line));

  /** Counts a refusal by its reason and logs the host it refused, if there was one, the first time. */
  const recordRefusal = (reason: PluginActivityRefusal, refusedHost: string | null): void => {
    logRefusal(
      `${reason}\n${refusedHost ?? ''}`,
      () => `Refused an outbound request of plugin '${slug}' (${reason}): ${refusedHost ?? 'the URL names no host'}`,
    );
    record({ pluginId, installedAt, slug, counter: PluginActivityCounter.Refusal, label: reason, failed: false });
  };

  // The hosts of a `configured` plugin come from its configuration, which
  // this client can't hold it to yet, so it reaches nothing (#1293).
  if (outboundDomains === 'configured') {
    return {
      fetch: async (url: string): Promise<Response> => {
        recordRefusal('configured_domains', requestedHostname(url));
        throw new PluginOutboundDomainsNotSupportedError(slug);
      },
    };
  }

  // Copied into a Set at construction, as the emit allowlist is: a later
  // mutation of the plugin manifest object must not widen where the plugin
  // may go. An exact match in the canonical form the outbound HTTP policy
  // compares its own lists in. No wildcard and no subdomain match: the
  // plugin manifest validator accepts neither (#1083).
  const declaredHosts: ReadonlySet<string> = new Set(outboundDomains.map(canonicalHostname));
  const allowHost = (hostname: string): boolean => declaredHosts.has(canonicalHostname(hostname));

  /**
   * Counts the fetch as an outbound call to the host the plugin asked for.
   * A host the plugin manifest doesn't declare is never a label, so a call
   * the service let fail before asking the host rule (an unsupported scheme,
   * say) counts as the refusal the rule would have given (#67).
   *
   * A declared host with a scheme secure-http won't send
   * (`ftp://api.example.com/`) counts as a failed outbound call, although
   * nothing left the server: the service refuses it before any lookup, and
   * none of the fixed refusal reasons fits it.
   */
  const recordOutboundCall = (hostname: string, failed: boolean, startedAt: number): void => {
    const host = canonicalHostname(hostname);
    if (!declaredHosts.has(host)) {
      recordRefusal('undeclared_host', host);
      return;
    }

    const durationMs = performance.now() - startedAt;
    record({
      pluginId,
      installedAt,
      slug,
      counter: PluginActivityCounter.OutboundCall,
      label: host,
      failed,
      durationMs,
    });
  };

  return {
    fetch: async (url: string, request: PluginHttpRequest): Promise<Response> => {
      const hostname = requestedHostname(url);
      // A URL that names no host names none of the declared hosts. It never
      // goes out, and there's no host to label it with (#67).
      if (hostname === null) {
        recordRefusal('undeclared_host', null);
        throw new PluginHttpRequestFailedError(slug, 'INVALID_REQUEST_URL', null);
      }

      const startedAt = performance.now();
      let answer: SafeHttpResponse<ArrayBuffer>;
      try {
        answer = await secureHttp.request<ArrayBuffer>(url, {
          method: request.method,
          headers: withoutCompression(request.headers),
          body: request.body,
          signal: request.signal,
          responseType: 'arraybuffer',
          allowHost,
        });
      } catch (err) {
        const refusal = refusalOf(err);
        // The service reports a cancelled request as a network error.
        const cancelled = request.signal?.aborted === true && err instanceof SafeHttpError;
        // A redirect refused mid-chain still sent the first request, which
        // the declared host answered with the redirect: that call failed,
        // and the refusal counts as well. A request the plugin cancelled
        // didn't fail: counted as failed, a plugin that times out slow
        // requests would look like its upstream was down. A timeout did
        // fail, even if the plugin cancelled while the service was still
        // reporting it: the service's own timer had fired first (#67).
        if (refusal === undefined || refusal.onRedirect) {
          const failed = refusal !== undefined || !cancelled || err instanceof RequestTimeoutError;
          recordOutboundCall(hostname, failed, startedAt);
        }

        if (refusal !== undefined) {
          recordRefusal(refusal.reason, refusal.refusedHost);
        }

        // The plugin cancelled on purpose and must be able to tell that from
        // an outage, so it gets its signal's own reason, as fetch gives. The
        // reason is the plugin's own value or the platform's AbortError, and
        // names no URL. A bug stays a bug (#1083).
        if (cancelled) {
          throw request.signal?.reason;
        }

        throw toPluginError(slug, hostname, err, refusal);
      }

      // The host answered, whatever the status: the upstream's 404 or 503 is
      // its answer, not a failed request (#67).
      recordOutboundCall(hostname, false, startedAt);
      return toResponse(answer);
    },
  };
}

/**
 * The host of the URL the plugin asked for, or null when there is none: a URL
 * that can't be parsed, or one that parses but names no host, such as
 * `file:///x` or `mailto:`. The caller refuses either as an undeclared host
 * without calling out, and gives the plugin the runtime's own error, which
 * names no URL: Node's parser puts the input on the TypeError it throws, so
 * that error is never passed on. There is no host to send it to, and none to
 * name in a failure (#1083).
 */
function requestedHostname(url: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }

  return hostname === '' ? null : hostname;
}

/**
 * A failed request that was a refusal: the plugin's own host rule refused a
 * host, which the plugin is told by name, or the outbound HTTP policy refused
 * an address (#67). `onRedirect` says the refusal came on a redirect, after
 * the first request had left.
 */
interface RequestRefusal {
  readonly onRedirect: boolean;
  readonly reason: Extract<PluginActivityRefusal, 'outbound_http_policy' | 'undeclared_host'>;
  readonly refusedHost: string;
}

/**
 * Which refusal a failed request was, if it was one, on the first URL or
 * wrapped as a redirect's cause. One classifier serves both the count and the
 * plugin's error, so the two can't disagree (#67).
 *
 * - secure-http raises HostNotAllowedError only from the plugin's own host
 *   rule, the hosts its plugin manifest declares (#1083).
 * - An SsrfRejectionError is a policy refusal only for the outbound HTTP
 *   policy's own reasons. A DNS failure arrives as one too, and counts as a
 *   failed call, so an upstream DNS outage reads as failures, not as a run of
 *   refusals.
 */
function refusalOf(err: unknown): RequestRefusal | undefined {
  const onRedirect = err instanceof RedirectToDisallowedTargetError;
  const failure = onRedirect ? err.cause : err;

  if (failure instanceof HostNotAllowedError) {
    return { reason: 'undeclared_host', refusedHost: failure.host, onRedirect };
  }

  if (failure instanceof SsrfRejectionError && IS_OUTBOUND_HTTP_POLICY_REASON[failure.reason]) {
    return { reason: 'outbound_http_policy', refusedHost: failure.host, onRedirect };
  }

  return undefined;
}

/**
 * What the plugin sees of a failed request: only the runtime's own errors,
 * naming a host, never a URL. The service's error carries the whole URL, and
 * a redirect's target, so none of it is copied across, not even as `cause`.
 * Anything that isn't a SafeHttpError is a bug and propagates as it is
 * (#1083).
 */
function toPluginError(slug: string, hostname: string, err: unknown, refusal: RequestRefusal | undefined): unknown {
  if (refusal?.reason === 'undeclared_host') {
    return new PluginOutboundDomainNotDeclaredError(slug, refusal.refusedHost);
  }

  if (err instanceof SafeHttpError) {
    return new PluginHttpRequestFailedError(slug, err.code, hostname);
  }

  return err;
}

/**
 * The plugin's headers, asking for the identity encoding only. The service
 * returns the bytes as they arrived and never decompresses, so a compressed
 * answer would reach the plugin as a Response whose `json()` fails. Leaving
 * the header out isn't enough: with no Accept-Encoding a server may pick any
 * coding (#1083).
 */
function withoutCompression(headers: Readonly<Record<string, string>>): Record<string, string> {
  const kept = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'accept-encoding');
  return { ...Object.fromEntries(kept), 'accept-encoding': 'identity' };
}

/** What fetch reports of an answer and the Response constructor can't be given. */
interface FetchedFields {
  readonly redirected: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
}

function toResponse(answer: SafeHttpResponse<ArrayBuffer>): Response {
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
    url: answer.finalUrl,
    redirected: answer.redirectCount > 0,
  });
}

/**
 * Gives a built Response what fetch's own would carry: the status as it
 * arrived, whatever its range, the URL that answered and whether a redirect
 * led there. The constructor takes none of these, and a DataGateway driver
 * written against fetch reads them, to branch on a status or to resolve a
 * relative link against `response.url`. The reason phrase goes with them:
 * the constructor would take it, but throws on one it finds malformed, and
 * a driver reports it when a request fails (the IGDB driver's token request
 * does). They are set on the object itself,
 * over the prototype's getters, and `clone` is wrapped so a copy keeps them
 * (#1083).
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
