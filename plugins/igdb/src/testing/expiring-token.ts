import type { UpstreamFetch } from '@boardgamesempire/gateway-driver-contract';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import { setTimeout as delay } from 'node:timers/promises';

/** The text an IGDB query carries to take part in the expiring-token scenario. */
export const EXPIRE_THE_TOKEN = 'expire the token';

/** How often the held token request asks whether its call has ended. */
const CALL_END_POLL_MS = 25;

/**
 * How long the held token request waits for its call to end before it fails
 * the scenario: inside the 10 s the driver gives a token request, so this
 * failure, which says what went wrong, comes first.
 */
const CALL_END_WAIT_MS = 8_000;

/** The recorded search a scenario query is answered with once its token is good. */
const STAND_IN_QUERY = 'Hollow Knight';

const IGDB_HOST = 'api.igdb.com';

export interface ExpiringTokenOptions {
  /** How long the held token request waits for its call to end. */
  readonly callEndWaitMs?: number;

  /**
   * The plugin's context, which answers whether the call being served has
   * ended: in a separate process, a request for an ended call is refused
   * with `PLUGIN_CALL_ENDED`.
   */
  readonly context: Pick<PluginContext, 'config'>;

  /** How often the held token request asks whether its call has ended. */
  readonly pollMs?: number;

  /** Answers every request the scenario doesn't: IGDB's recorded answers. */
  readonly recorded: UpstreamFetch;
}

/**
 * IGDB's recorded answers with one scenario on top, for the coordinator e2e
 * of a shared token refresh whose starting call ends first (#1084).
 *
 * An IGDB query whose body holds {@link EXPIRE_THE_TOKEN} begins it, and
 * answers 401 for any access token the scenario didn't hand out, so the
 * token every call started with has expired for it. The first token request
 * after that is held until the call it was made for has ended, then fails
 * with the server's `PLUGIN_CALL_ENDED`, as the plugin's `http.fetch` would.
 * It learns that by asking the server for the call's own settings, which the
 * server refuses that way once the call has ended, so the refusal is the
 * server's own, not one made up here. Waiting for that event, not for a
 * fixed time, keeps the scenario from depending on how fast the machine is.
 * Every later token request is answered at once with a new token, and a
 * scenario query carrying one is answered as the recorded search for Hollow
 * Knight.
 *
 * Every request without the marker, and every token request before the
 * first marker query, goes to the recorded answers unchanged. Once begun,
 * the scenario stays on for the driver whose fetch this is. Its state
 * belongs to that fetch and only grows by one token per refresh, so it holds
 * for as long as the plugin's process runs.
 */
export function expiringTokenFetch(options: ExpiringTokenOptions): UpstreamFetch {
  const { context, recorded, pollMs = CALL_END_POLL_MS, callEndWaitMs = CALL_END_WAIT_MS } = options;
  const handedOut = new Set<string>();
  let begun = false;
  let held = false;

  return async (url, request) => {
    if (new URL(url).host === IGDB_HOST) {
      const { body } = request;

      if (body === undefined || !body.includes(EXPIRE_THE_TOKEN)) {
        return recorded(url, request);
      }

      begun = true;

      if (!handedOut.has(bearerTokenOf(request))) {
        return new Response(null, { status: 401, statusText: 'Unauthorized' });
      }

      return recorded(url, { ...request, body: body.replaceAll(EXPIRE_THE_TOKEN, STAND_IN_QUERY) });
    }

    if (!begun) {
      return recorded(url, request);
    }

    if (!held) {
      held = true;
      throw await callEnded(context, { pollMs, callEndWaitMs, signal: request.signal });
    }

    const token = `scenario-token-${handedOut.size + 1}`;
    handedOut.add(token);

    return Response.json({ access_token: token, expires_in: 3600, token_type: 'bearer' });
  };
}

function bearerTokenOf(request: Parameters<UpstreamFetch>[1]): string {
  return (request.headers['authorization'] ?? '').replace(/^Bearer /, '');
}

const isCallEnded = (error: unknown): error is Error =>
  error instanceof Error && 'code' in error && error.code === 'PLUGIN_CALL_ENDED';

/**
 * The server's `PLUGIN_CALL_ENDED` refusal, once the call being served has
 * ended. Any other answer, settings or a refusal of the unit, says the call
 * is live, and it asks again. A call that doesn't end in time fails the
 * scenario, saying so.
 */
async function callEnded(
  context: Pick<PluginContext, 'config'>,
  wait: { readonly callEndWaitMs: number; readonly pollMs: number; readonly signal?: AbortSignal },
): Promise<Error> {
  const giveUpAt = Date.now() + wait.callEndWaitMs;

  for (;;) {
    try {
      await context.config.unit();
    } catch (error) {
      if (isCallEnded(error)) {
        return error;
      }
    }

    if (Date.now() >= giveUpAt) {
      return new Error(
        `The expiring-token scenario held its first token request ${wait.callEndWaitMs} ms, and the call that made it never ended`,
      );
    }

    await delay(wait.pollMs, undefined, { signal: wait.signal });
  }
}
