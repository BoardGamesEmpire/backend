import { PluginActivityCounter } from '@bge/database';
import type { SafeHttpMethod, SafeHttpResponse, SecureHttpService, SsrfRejectionReason } from '@bge/secure-http';
import {
  canonicalHostname,
  HostNotAllowedError,
  isSafeHttpMethod,
  RedirectSchemeDowngradeError,
  RedirectToDisallowedTargetError,
  requestPort,
  RequestTimeoutError,
  SafeHttpError,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { PluginHttp, PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import type { OutboundHost } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { PluginActivityRefusal, PluginActivitySample } from '../activity/plugin-activity.types';
import type { WireResponse } from '../separate-process/protocol';
import { PluginHttpRequestFailedError, PluginOutboundDomainNotDeclaredError } from './context.errors';
import { toResponse, withoutSetCookie } from './fetched-response';
import { isOutboundHostAllowed } from './outbound-hosts';
import { createRefusalLog } from './refusal-log';

/**
 * Logs each refusal with the host it refused (#67). The counts keep only the
 * refusal's reason, so a refused host never reaches the database or OTel;
 * this log is the one place a server admin can see where a plugin tried to go.
 * Each reason and host is logged once per plugin, so a plugin retrying a
 * refused host can't flood the log.
 */
const logger = new Logger('PluginHttp');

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
 * plugin is held to its outbound domains wherever a redirect sends it.
 *
 * `currentHosts` answers those as they stand: the plugin manifest's fixed
 * hosts and the ones the server's settings hold now, so an admin's change
 * needs no restart (#1293). It is asked once for each fetch, and the whole
 * request keeps that answer, its redirects and its count included.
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
  currentHosts: () => readonly OutboundHost[],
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

  /**
   * Counts the fetch as an outbound call to the host the plugin asked for.
   * A host that isn't one of the plugin's is never a label, so a call the
   * service let fail before asking the host rule (an unsupported scheme, say)
   * counts as the refusal the rule would have given (#67).
   *
   * A declared host with a scheme secure-http won't send
   * (`ftp://api.example.com/`) counts as a failed outbound call, although
   * nothing left the server: the service refuses it before any lookup, and
   * none of the fixed refusal reasons fits it. Such a URL has no port the
   * service would use, so only its host is compared.
   */
  const recordOutboundCall = (
    { hostname, port }: RequestedHost,
    hosts: readonly OutboundHost[],
    failed: boolean,
    startedAt: number,
  ): void => {
    const host = canonicalHostname(hostname);
    const declared =
      port === null ? hosts.some((known) => known.hostname === host) : isOutboundHostAllowed(hosts, host, port);

    if (!declared) {
      recordRefusal('undeclared_host', port === null ? host : `${host}:${port}`);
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
      // Read before anything is counted: a method the server's HTTP client
      // doesn't send is refused here, as a request from a separate process
      // is (#197).
      const method = methodOf(request.method);

      const asked = requestedHost(url);
      // A URL that names no host names none of the declared hosts. It never
      // goes out, and there's no host to label it with (#67).
      if (asked === null) {
        recordRefusal('undeclared_host', null);
        throw new PluginHttpRequestFailedError(slug, 'INVALID_REQUEST_URL', null);
      }

      const hosts = currentHosts();
      const startedAt = performance.now();
      let answer: SafeHttpResponse<ArrayBuffer>;
      try {
        answer = await secureHttp.request<ArrayBuffer>(url, {
          method,
          headers: withoutCompression(request.headers),
          body: request.body,
          signal: request.signal,
          responseType: 'arraybuffer',
          allowHost: (hostname, port) => isOutboundHostAllowed(hosts, hostname, port),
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
          recordOutboundCall(asked, hosts, failed, startedAt);
        }

        if (refusal !== undefined) {
          // An undeclared host is always named with its port: with `nas:8000`
          // allowed, a refusal of plain `nas` would read as a contradiction.
          recordRefusal(refusal.reason, refusedInLog(refusal));
        }

        // The plugin cancelled on purpose and must be able to tell that from
        // an outage, so it gets its signal's own reason, as fetch gives. The
        // reason is the plugin's own value or the platform's AbortError, and
        // names no URL. A bug stays a bug (#1083).
        if (cancelled) {
          throw request.signal?.reason;
        }

        throw toPluginError(slug, asked.hostname, err, refusal);
      }

      // The host answered, whatever the status: the upstream's 404 or 503 is
      // its answer, not a failed request (#67).
      recordOutboundCall(asked, hosts, false, startedAt);
      return toResponse(wireResponseOfAnswer(answer));
    },
  };
}

/** The host a plugin's URL names. The port is null for a scheme the service won't send, which has no port to use. */
interface RequestedHost {
  readonly hostname: string;
  readonly port: number | null;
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
function requestedHost(url: string): RequestedHost | null {
  if (!URL.canParse(url)) {
    return null;
  }

  const parsed = new URL(url);

  if (parsed.hostname === '') {
    return null;
  }

  const sendable = parsed.protocol === 'http:' || parsed.protocol === 'https:';

  return { hostname: parsed.hostname, port: sendable ? requestPort(parsed) : null };
}

/**
 * A failed request that was a refusal: the plugin's own host rule refused a
 * host, which the plugin is told by name and port, or the outbound HTTP policy
 * refused an address or a redirect (#67). `onRedirect` says the refusal came
 * on a redirect, after the first request had left.
 */
type RequestRefusal = {
  readonly onRedirect: boolean;
  readonly refusedHost: string;
} & (
  | { readonly port: number; readonly reason: Extract<PluginActivityRefusal, 'undeclared_host'> }
  | {
      /** A redirect from https to http, which no setting of the policy allows (#1331). */
      readonly insecureRedirect: boolean;

      readonly reason: Extract<PluginActivityRefusal, 'outbound_http_policy'>;
    }
);

/** The refused host as the server's log names it, with what else a server admin needs to know why. */
function refusedInLog(refusal: RequestRefusal): string {
  if (refusal.reason === 'undeclared_host') {
    return `${refusal.refusedHost}:${refusal.port}`;
  }

  return refusal.insecureRedirect ? `${refusal.refusedHost}, redirected from https to http` : refusal.refusedHost;
}

/**
 * Which refusal a failed request was, if it was one, on the first URL or
 * wrapped as a redirect's cause. One classifier serves both the count and the
 * plugin's error, so the two can't disagree (#67).
 *
 * - secure-http raises HostNotAllowedError only from the plugin's own host
 *   rule, its outbound domains (#1083).
 * - A redirect from https to http is refused for every caller, not by the
 *   plugin's rule, so it counts as the outbound HTTP policy's (#1331).
 * - An SsrfRejectionError is a policy refusal only for the outbound HTTP
 *   policy's own reasons. A DNS failure arrives as one too, and counts as a
 *   failed call, so an upstream DNS outage reads as failures, not as a run of
 *   refusals.
 */
function refusalOf(err: unknown): RequestRefusal | undefined {
  const onRedirect = err instanceof RedirectToDisallowedTargetError;
  const failure = onRedirect ? err.cause : err;

  if (failure instanceof HostNotAllowedError) {
    return { reason: 'undeclared_host', refusedHost: failure.host, port: failure.port, onRedirect };
  }

  if (failure instanceof RedirectSchemeDowngradeError) {
    return { reason: 'outbound_http_policy', refusedHost: failure.host, onRedirect, insecureRedirect: true };
  }

  if (failure instanceof SsrfRejectionError && IS_OUTBOUND_HTTP_POLICY_REASON[failure.reason]) {
    return { reason: 'outbound_http_policy', refusedHost: failure.host, onRedirect, insecureRedirect: false };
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
    return new PluginOutboundDomainNotDeclaredError(slug, refusal.refusedHost, refusal.port);
  }

  if (err instanceof SafeHttpError) {
    return new PluginHttpRequestFailedError(slug, err.code, hostname);
  }

  return err;
}

/**
 * The method a plugin named, in capitals, as the server's HTTP client sends
 * every method it knows (#197). The contract types GET and POST, but a
 * JavaScript plugin can write `'post'`, which the client would put on the
 * wire as written, and which a request from a separate process is read as
 * too. A method the client doesn't send (TRACE, say), or one that isn't
 * text, is refused with a TypeError, as it is from a separate process.
 */
function methodOf(method: PluginHttpRequest['method'] | undefined): SafeHttpMethod | undefined {
  const named: unknown = method;
  if (named === undefined) {
    return undefined;
  }

  const capitals = typeof named === 'string' ? named.toUpperCase() : named;
  if (!isSafeHttpMethod(capitals)) {
    throw new TypeError(`The server's HTTP client sends no '${String(named)}' request`);
  }

  return capitals;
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

/**
 * The service's answer as the fields a Response is rebuilt from. `set-cookie`
 * stays out of `headers`: the service joins it, and the cookies come from its
 * own list (#1083).
 */
function wireResponseOfAnswer(answer: SafeHttpResponse<ArrayBuffer>): WireResponse {
  return {
    status: answer.status,
    statusText: answer.statusText,
    url: answer.finalUrl,
    redirected: answer.redirectCount > 0,
    headers: withoutSetCookie(Object.entries(answer.headers)),
    setCookie: [...answer.setCookie],
    body: answer.body,
  };
}
