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

/** Bumped whenever a message below changes shape; `load` carries it, so a skewed child refuses to start. */
export const PROTOCOL_VERSION = 1;

/** What a `call` is addressed to: the plugin's product, or a driver the product handed out. */
export type CallTarget = { kind: 'product' } | { driverId: number; kind: 'driver' };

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

export type HostMessage =
  | {
      actor: PluginActorView | null;
      config: Record<string, unknown>;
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

export type ChildMessage =
  | { productKind: 'function' | 'object'; t: 'loaded' }
  | { error: WireError; t: 'load-failed' }
  | { id: number; t: 'next'; value: unknown }
  | { error: WireError; id: number; t: 'error' }
  | { id: number; t: 'complete' }
  | {
      args: unknown[];
      callId: number | null;
      id: number;
      kind: 'http.fetch' | 'http.abort' | 'config.unit' | 'secrets.unit';
      t: 'request';
    }
  | { level: 'debug' | 'info' | 'warn' | 'error'; message: string; t: 'log' }
  | { callId: number | null; name: string; payload: unknown; t: 'emit' }
  | { seq: number; t: 'pong' }
  | { t: 'disposed' };
