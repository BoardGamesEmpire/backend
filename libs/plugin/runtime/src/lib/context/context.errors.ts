import type { SafeHttpErrorCode } from '@bge/secure-http';

/**
 * Typed failures for the plugin context surface (#59 Phase B).
 *
 * Unlike the loader errors, these deliberately DO cross into plugin code.
 * `UnknownActorKindError` is thrown from `PluginContext.actor.current()`.
 * Returning `null` instead would be indistinguishable from an
 * unauthenticated context and would let a de-synced or forged CLS actor read
 * as "nobody" — the loud failure is the safer signal for both sides. The
 * outbound-domain and request-failed errors are every rejection of
 * `PluginContext.http.fetch`, and carry a `code` so a plugin can recognise
 * them without importing anything from the server (#1083).
 *
 * The two at the end are the server's own: what it tells its callers of a
 * plugin's separate process that didn't load or is gone (#197). Neither
 * reaches the plugin, whose process is what failed.
 */

/**
 * The CLS actor carries a `kind` outside the host `Actor` union, so no
 * projection onto `PluginActorView` is defined for it. A closed union means
 * this is unreachable for host-populated scopes; it guards against a forged
 * or version-skewed CLS value, never against a new host variant (the
 * projection's exhaustiveness check catches those at compile time).
 */
export class UnknownActorKindError extends Error {
  override readonly name = 'UnknownActorKindError';

  constructor(public readonly actorKind: unknown) {
    super(`Actor kind '${String(actorKind)}' has no PluginActorView projection`);
  }
}

/**
 * A plugin's request, or a redirect it was sent on, went to a host its
 * plugin manifest's `network.outboundDomains` doesn't declare. The message names the
 * hostname, never the URL: a URL can carry a token in its query (#1083).
 */
export class PluginOutboundDomainNotDeclaredError extends Error {
  override readonly name = 'PluginOutboundDomainNotDeclaredError';
  readonly code = 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED' as const;

  constructor(
    public readonly slug: string,
    public readonly hostname: string,
  ) {
    super(
      `Plugin '${slug}' may not reach '${hostname}': it is not declared in the plugin manifest's network.outboundDomains`,
    );
  }
}

/**
 * A plugin's request failed for a reason other than an undeclared host: the
 * outbound HTTP policy refused the address or a redirect, the request timed
 * out, the network failed, the answer was too large, or the URL was not one
 * the client can send. `code` is the secure HTTP service's own, so a plugin
 * can tell a timeout from a refused address; `hostname` is the host the
 * plugin asked for, or null when its URL could not be parsed or names no
 * host.
 *
 * Only these fields cross. The service's error names the whole URL, and a
 * redirect's target, in its message and fields, and a URL can carry a secret
 * in its query: a driver that logs `err.message`, or a logger that prints a
 * `cause` chain, would print it. So the underlying error is never attached
 * (#1083).
 */
export class PluginHttpRequestFailedError extends Error {
  override readonly name = 'PluginHttpRequestFailedError';

  constructor(
    public readonly slug: string,
    public readonly code: SafeHttpErrorCode,
    public readonly hostname: string | null,
  ) {
    super(
      hostname === null
        ? `Plugin '${slug}' made a request whose URL could not be parsed or names no host (${code})`
        : `Plugin '${slug}': the request to '${hostname}' failed (${code})`,
    );
  }
}

/**
 * The plugin declares `network.outboundDomains: 'configured'`: the hosts come
 * from its configuration, which the HTTP client can't hold it to yet (#1293).
 * Every request is refused rather than let through unbounded.
 */
export class PluginOutboundDomainsNotSupportedError extends Error {
  override readonly name = 'PluginOutboundDomainsNotSupportedError';
  readonly code = 'PLUGIN_OUTBOUND_DOMAINS_CONFIGURED_UNSUPPORTED' as const;

  constructor(public readonly slug: string) {
    super(`Plugin '${slug}' declares configured outbound domains, which the plugin HTTP client does not support yet`);
  }
}

/**
 * A plugin's separate process has exited (#197), so a call to the plugin
 * can't be made, or was still waiting for its answer when the process went.
 * The process ran out of memory, crashed, or was ended by the server; the
 * server's log says which. Nothing of the plugin's is in the message.
 */
export class PluginProcessExitedError extends Error {
  override readonly name = 'PluginProcessExitedError';

  /**
   * gRPC `UNAVAILABLE`, the status the coordinator answers a call with when
   * the plugin serving it is gone: the caller may try again, once the plugin
   * is running. Written as its number, so this library needs no gRPC package
   * to name it.
   */
  readonly code = 14;

  constructor(public readonly slug: string) {
    super(`Plugin '${slug}' is not running: its separate process has exited`);
  }
}

/**
 * A plugin's separate process didn't say it had loaded the plugin in time
 * (#197): the plugin's entrypoint or factory never settled. The server ends
 * the process and fails the load.
 */
export class PluginProcessLoadTimeoutError extends Error {
  override readonly name = 'PluginProcessLoadTimeoutError';

  constructor(
    public readonly slug: string,
    public readonly timeoutMs: number,
  ) {
    super(`Plugin '${slug}' did not finish loading in its separate process within ${timeoutMs} ms`);
  }
}
