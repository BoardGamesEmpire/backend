import type {
  PluginActorView,
  PluginContext,
  PluginHttpRequest,
  PluginLogger,
} from '@boardgamesempire/plugin-contract';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { deepFreeze } from '../../config/deep-freeze';
import { toResponse } from '../../context/fetched-response';
import type { ChildMessage, ChildRequest, HttpFetchInit } from '../protocol';
import { PLUGIN_PROCESS_MAX_LINE_BYTES } from '../protocol';
import { fromWireError, RebuiltEmitNotDeclaredError } from '../wire-errors';
import type { ReplyFrame, SnapshotFrame } from './server-frames';
import { isRecord, isStringRecord, wireResponseOf } from './server-frames';

/**
 * Whom the plugin's code acts for at a moment in its separate process
 * (#197): the call it serves, by the server's id for it, and that call's
 * actor. Outside every call the plugin acts as its Server-wide self:
 * `callId` is null and the actor is the one it loaded with, which is the
 * scope the server runs such a request in.
 */
export interface CallScope {
  readonly actor: PluginActorView | null;
  readonly callId: number | null;
}

/** Sends one frame to the server. Throws what the channel throws for a frame it can't clone. */
export type SendFrame = (frame: ChildMessage) => void;

const TRUNCATED = '… [truncated]';
const TRUNCATED_BYTES = new TextEncoder().encode(TRUNCATED).byteLength;

export interface ChildContextInput {
  /** The server's settings the plugin loaded with; later ones come in `snapshot` frames. */
  readonly config: Record<string, unknown>;

  /** The domain events the plugin's manifest declares; an emit of any other name is refused. */
  readonly emits: readonly string[];

  readonly identity: { readonly pluginId: string; readonly slug: string };
  readonly loadActor: PluginActorView | null;
  readonly scope: AsyncLocalStorage<CallScope>;

  /** The server's plugin secrets the plugin loaded with; later ones come in `snapshot` frames. */
  readonly secrets: Record<string, string>;

  readonly send: SendFrame;
}

/** What a request's reply settles. */
type Settle = (reply: ReplyFrame) => void;

/**
 * The `PluginContext` a plugin gets in its separate process (#197), with
 * the in-process context's shape. The child holds no authority of its own:
 * every capability is a request the server answers with the authority
 * consented to the plugin, and counts there (#67). Only what the contract
 * makes synchronous is answered here: the settings and secrets snapshots
 * the server pushes, and the actor of the call being served.
 */
export class ChildContext {
  readonly pluginContext: PluginContext;
  private config: Readonly<Record<string, unknown>>;
  private readonly declaredEmits: ReadonlySet<string>;
  private readonly identity: { readonly pluginId: string; readonly slug: string };
  private readonly loadActor: PluginActorView | null;
  private nextRequestId = 1;

  /** Each request still waiting for its reply, by its id. */
  private readonly pending = new Map<number, Settle>();

  private readonly scope: AsyncLocalStorage<CallScope>;
  private secrets: Readonly<Record<string, string>>;
  private readonly send: SendFrame;

  /**
   * Keeps what it needs of `input`, never `input` itself, and builds the
   * plugin's closures in a method, which can't see `input` either. So once
   * a snapshot replaces the settings and secrets the plugin loaded with,
   * nothing here holds them, and a rotated secret doesn't linger (#197).
   */
  constructor(input: ChildContextInput) {
    this.declaredEmits = new Set(input.emits);
    this.identity = { pluginId: input.identity.pluginId, slug: input.identity.slug };
    this.loadActor = input.loadActor;
    this.scope = input.scope;
    this.send = input.send;
    this.config = deepFreeze(input.config);
    this.secrets = deepFreeze(input.secrets);
    this.pluginContext = this.buildPluginContext();
  }

  /** Takes the settings or secrets the server pushed after a refresh; each is frozen once, here. */
  applySnapshot(snapshot: SnapshotFrame): void {
    if (snapshot.config !== undefined) {
      this.config = deepFreeze(snapshot.config);
    }

    if (snapshot.secrets !== undefined) {
      this.secrets = deepFreeze(snapshot.secrets);
    }
  }

  /** Settles the request a reply answers. A reply for a request the plugin abandoned, or never made, is dropped. */
  settle(reply: ReplyFrame): void {
    const settle = this.pending.get(reply.id);
    if (settle === undefined) {
      return;
    }

    this.pending.delete(reply.id);
    settle(reply);
  }

  private buildPluginContext(): PluginContext {
    return {
      pluginId: this.identity.pluginId,
      slug: this.identity.slug,
      logger: this.buildLogger(),
      config: {
        current: (): Readonly<Record<string, unknown>> => this.config,
        unit: (): Promise<Readonly<Record<string, unknown>>> => this.unitRecord('config.unit', isRecord),
      },
      secrets: {
        current: (): Readonly<Record<string, string>> => this.secrets,
        unit: (): Promise<Readonly<Record<string, string>>> => this.unitRecord('secrets.unit', isStringRecord),
      },
      events: {
        emit: (eventName: string, payload: unknown): void => {
          // The emit itself is never sent. The server refuses an undeclared
          // name too, should a plugin send one by hand (#67).
          if (!this.declaredEmits.has(eventName)) {
            this.refuseEmit(eventName);
          }

          // A payload the channel can't clone throws to the plugin here.
          this.send({ t: 'emit', callId: this.callId(), name: eventName, payload });
        },
      },
      actor: {
        current: (): PluginActorView | null => {
          const store = this.scope.getStore();

          return store === undefined ? this.loadActor : store.actor;
        },
      },
      // A property, as the contract asks, so a plugin can hand it on by itself.
      http: { fetch: (url: string, request: PluginHttpRequest): Promise<Response> => this.fetch(url, request) },
    };
  }

  private buildLogger(): PluginLogger {
    const log =
      (level: 'debug' | 'info' | 'warn' | 'error') =>
      (message: string): void => {
        // A logger never throws into the plugin, as the server's doesn't.
        try {
          this.send({ t: 'log', level, message: truncateLogMessage(String(message)) });
        } catch {
          // Nothing to tell: the line is lost, as it would be on a closed channel.
        }
      };

    return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  }

  private callId(): number | null {
    return this.scope.getStore()?.callId ?? null;
  }

  /**
   * One outbound request, made on the server by its HTTP client, which holds
   * it to the declared outbound domains and the outbound HTTP policy and
   * counts it for the calling unit (#1083, #67). The plugin's signal stays
   * here: an abort tells the server to stop (`http.abort`, with the
   * request's id), rejects at once with the signal's reason as fetch does,
   * and drops the request, so a late reply is ignored. The abort is heard
   * as the server's HTTP client hears it in-process: no other listener on
   * the signal can stop it from being heard (#197).
   */
  private fetch(url: string, request: PluginHttpRequest | undefined): Promise<Response> {
    const signal = request?.signal;
    // A request whose signal has already fired never starts, as with fetch.
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason);
    }

    let args: [string, HttpFetchInit];
    try {
      args = [String(url), fetchInitOf(request)];
      // Reading the request runs the plugin's code (a getter on its headers,
      // say), which can abort the signal before the request is sent (#197).
      signal?.throwIfAborted();
    } catch (err) {
      return Promise.reject(err);
    }

    const callId = this.callId();

    return new Promise<Response>((resolve, reject) => {
      let stopListening = (): void => undefined;

      const id = this.ask(
        (requestId) => ({ t: 'request', id: requestId, callId, kind: 'http.fetch', args }),
        (reply) => {
          stopListening();
          if (!reply.ok) {
            reject(fromWireError(reply.error));
            return;
          }

          const answer = wireResponseOf(reply.value);
          if (answer === null) {
            reject(new TypeError('The server answered the request with something that is not a response'));
            return;
          }

          try {
            resolve(toResponse(answer));
          } catch (err) {
            reject(err);
          }
        },
        reject,
      );

      if (id === null || signal === undefined) {
        return;
      }

      const onAbort = (): void => {
        stopListening();
        this.pending.delete(id);
        try {
          this.send({ t: 'request', id, callId, kind: 'http.abort', args: [] });
        } catch {
          // A closed channel has no request left to stop.
        }

        reject(signal.reason);
      };

      const listening = addAbortListener(signal, onAbort);
      stopListening = (): void => listening[Symbol.dispose]();
    });
  }

  /**
   * Refuses an emit of a domain event the manifest doesn't declare, as the
   * in-process context does: the server is told, so it logs and counts the
   * refusal for the call's unit (#67), and the plugin gets the in-process
   * context's error, by name and code, even when the notice can't be sent.
   */
  private refuseEmit(eventName: string): never {
    try {
      this.send({ t: 'refusal', kind: 'undeclared_emit', callId: this.callId(), event: String(eventName) });
    } catch {
      // A closed channel leaves no server to count it.
    }

    throw new RebuiltEmitNotDeclaredError(this.identity.slug, eventName);
  }

  /** Asks the server for the acting unit's own settings or secrets, read fresh on each call (#581, #228). */
  private unitRecord<T extends Record<string, unknown>>(
    kind: 'config.unit' | 'secrets.unit',
    isAnswer: (value: unknown) => value is T,
  ): Promise<Readonly<T>> {
    return new Promise((resolve, reject) => {
      const callId = this.callId();

      this.ask(
        (id) => ({ t: 'request', id, callId, kind, args: [] }),
        (reply) => {
          if (!reply.ok) {
            reject(fromWireError(reply.error));
            return;
          }

          if (!isAnswer(reply.value)) {
            reject(new TypeError(`The server answered ${kind} with something that is not a record`));
            return;
          }

          // Read fresh for this call, so freezing it shares nothing with another reader (#581).
          resolve(deepFreeze(reply.value));
        },
        reject,
      );
    });
  }

  /**
   * Sends the request `requestWith` builds under a new id, and waits for its
   * reply; the id is the answer. When the frame can't be sent, `onUnsent`
   * gets the reason and the answer is null.
   */
  private ask(
    requestWith: (id: number) => ChildRequest,
    settle: Settle,
    onUnsent: (reason: unknown) => void,
  ): number | null {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    this.pending.set(id, settle);

    try {
      this.send(requestWith(id));
    } catch (err) {
      this.pending.delete(id);
      onUnsent(err);

      return null;
    }

    return id;
  }
}

/**
 * A log message cut to {@link PLUGIN_PROCESS_MAX_LINE_BYTES} with the mark that says
 * so, the mark included, so the server never cuts it again. A character the
 * cut would split is left out whole.
 */
export function truncateLogMessage(message: string): string {
  // UTF-8 takes at most three bytes for each UTF-16 unit, so a short message needs no count.
  if (message.length * 3 <= PLUGIN_PROCESS_MAX_LINE_BYTES) {
    return message;
  }

  const bytes = new TextEncoder().encode(message);
  if (bytes.byteLength <= PLUGIN_PROCESS_MAX_LINE_BYTES) {
    return message;
  }

  // Streaming, the decoder holds back a character the cut split, rather than end on U+FFFD.
  const kept = new TextDecoder().decode(bytes.subarray(0, PLUGIN_PROCESS_MAX_LINE_BYTES - TRUNCATED_BYTES), {
    stream: true,
  });

  return kept + TRUNCATED;
}

/**
 * A thrown value for a log line: an Error's stack, or its text. The value is
 * the plugin's, and turning it into text can throw (a getter, a `toString`),
 * which a crash's last log line must survive.
 */
export function describeThrown(err: unknown): string {
  try {
    return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
  } catch {
    return 'a thrown value that could not be turned into text';
  }
}

/**
 * A plugin's request as it crosses to the server: the method as given, each
 * header as a pair of strings, and the body as a string or nothing. A body of
 * any other kind, a stream or a buffer, is refused with a TypeError, as the
 * contract types it a string (#1083).
 */
function fetchInitOf(request: PluginHttpRequest | undefined): HttpFetchInit {
  const body: unknown = request?.body;
  if (body !== undefined && typeof body !== 'string') {
    throw new TypeError("A plugin's request body must be a string");
  }

  const method: unknown = request?.method;
  const headers = Object.entries(request?.headers ?? {}).map(([name, value]): [string, string] => [
    name,
    String(value),
  ]);

  return { method: method === undefined ? undefined : String(method), headers, body };
}
