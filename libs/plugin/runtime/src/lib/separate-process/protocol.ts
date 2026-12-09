import type { PluginActorView } from '@boardgamesempire/plugin-contract';

/**
 * The messages the server and a plugin's separate process (#197) send each
 * other over the fork's IPC channel, serialized as `'advanced'` (the
 * structured clone, so an ArrayBuffer and a Map cross as themselves).
 *
 * The child bundle imports this module, so it holds types and constants only:
 * no import but a type, and nothing from the server. There is no grant or
 * ability request. The child never needs one, because every capability a
 * plugin has runs on the server: the child asks (`request`), the server
 * decides with the authority consented to the plugin, and answers (#197).
 */

/**
 * The protocol's version, which counts the versions that have shipped. A
 * message below that changes shape after a release bumps it; a change
 * before the next release doesn't, since the server and the bundle build
 * from one tree. `load` carries it, so a child from another release refuses
 * to start (#197).
 */
export const PROTOCOL_VERSION = 1;

/**
 * The longest line, in UTF-8 bytes, a plugin's separate process puts in the
 * server's log (#197). The child cuts each `log` frame's message to it, its
 * mark included, so the server never has to cut it again.
 */
export const PLUGIN_PROCESS_MAX_LINE_BYTES = 16_384;

/** What a `call` is addressed to: the plugin's product, or a driver the product handed out. */
export type CallTarget = { kind: 'product' } | { driverId: number; kind: 'driver' };

/**
 * What the child answers a product `invoke` with when the product handed out
 * an object, which it holds as a driver: the id the server addresses it by,
 * and the names it answers with a function, its own and those it inherits,
 * minus those every object has. The server checks a driver's shape from
 * these names as it checks a driver in-process, so a plugin's driver is
 * refused, or not, the same way in either execution mode (#197).
 */
export interface DriverHandle {
  driverId: number;
  operations: string[];
}

/** A failure as it crosses the channel: data, never a class (see `wire-errors.ts`). */
export interface WireError {
  /** A string code of a plugin-visible error, or the numeric gRPC status of a driver's. */
  code?: string | number;

  /** The fields a known error carries, never a URL or a cause. */
  fields?: Record<string, unknown>;

  message: string;
  name: string;
}

/** A fetch answer as it crosses the channel (see `fetched-response.ts`). */
export interface WireResponse {
  body: ArrayBuffer | null;

  /** Every header but `set-cookie`, which comes joined and can't be split again. */
  headers: [string, string][];

  redirected: boolean;

  /** Each `Set-Cookie` header by itself, in the order it arrived. */
  setCookie: string[];

  status: number;
  statusText: string;
  url: string;
}

/**
 * The request a plugin's `http.fetch` crosses with, as `args[1]`: the method
 * as given, each header as a pair of strings, and the body as a string or
 * nothing (#1083).
 */
export interface HttpFetchInit {
  readonly body: string | undefined;
  readonly headers: [string, string][];
  readonly method: string | undefined;
}

/**
 * What the child asks the server to do for the plugin, under an id of its
 * own that the server's `reply` answers. `callId` is the call the plugin was
 * serving when it asked, or null outside every call (#197).
 *
 * - `http.fetch` carries the URL as a string, then the request.
 * - `http.abort` stops the `http.fetch` whose id it reuses. It carries
 *   nothing and gets no reply: the plugin's fetch has already rejected with
 *   its signal's reason, and a late reply to the fetch is dropped.
 * - `config.unit` and `secrets.unit` carry nothing.
 */
export type ChildRequest =
  | { args: [url: string, init: HttpFetchInit]; callId: number | null; id: number; kind: 'http.fetch'; t: 'request' }
  | { args: []; callId: number | null; id: number; kind: 'http.abort'; t: 'request' }
  | { args: []; callId: number | null; id: number; kind: 'config.unit' | 'secrets.unit'; t: 'request' };

export type ServerMessage =
  | {
      actor: PluginActorView | null;
      config: Record<string, unknown>;

      /**
       * The domain events the plugin's manifest declares in `events.emits`.
       * The child refuses an emit of any other name, as the in-process
       * context does, and sends a `refusal` instead of the emit. The server
       * still refuses an emit of an undeclared name itself.
       */
      emits: string[];

      entrypoint: string;
      identity: { pluginId: string; slug: string };
      secrets: Record<string, string>;
      t: 'load';
      v: typeof PROTOCOL_VERSION;
    }
  | { actor: PluginActorView | null; args: unknown[]; id: number; op: string; t: 'call'; target: CallTarget }
  | { id: number; t: 'unsubscribe' }
  | { config?: Record<string, unknown>; secrets?: Record<string, string>; t: 'snapshot' }
  | { id: number; ok: true; t: 'reply'; value: unknown }
  | { error: WireError; id: number; ok: false; t: 'reply' }
  | { t: 'dispose' }
  | { seq: number; t: 'ping' };

/**
 * Tells the server the child refused something the plugin tried, so the
 * server logs and counts it as it does an in-process refusal (#67). It is
 * one-way: the plugin already has its error, and no reply comes.
 *
 * - `undeclared_emit` names, as `event`, the domain event the plugin tried
 *   to emit without its manifest declaring it: the plugin's own string.
 *
 * `callId` is the call the plugin was serving, or null outside every call,
 * so the refusal counts against that call's unit.
 */
export interface ChildRefusal {
  callId: number | null;
  event: string;
  kind: 'undeclared_emit';
  t: 'refusal';
}

export type ChildMessage =
  | { productKind: 'function' | 'object'; t: 'loaded' }
  | { error: WireError; t: 'load-failed' }
  | { id: number; t: 'next'; value: unknown }
  | { error: WireError; id: number; t: 'error' }
  | { id: number; t: 'complete' }
  | ChildRequest
  | { level: 'debug' | 'info' | 'warn' | 'error'; message: string; t: 'log' }
  | { callId: number | null; name: string; payload: unknown; t: 'emit' }
  | ChildRefusal
  | { seq: number; t: 'pong' }
  | { t: 'disposed' };
