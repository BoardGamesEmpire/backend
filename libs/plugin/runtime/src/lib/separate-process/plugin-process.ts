import { describeThrown, logFailure } from '@bge/logger';
import type { PluginContext, PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import type { Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { fork } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import type { Subscriber } from 'rxjs';
import { Observable } from 'rxjs';
import { PluginProcessExitedError, PluginProcessLoadTimeoutError } from '../context/context.errors';
import { toWireResponse } from '../context/fetched-response';
import { PluginEmitNotDeclaredError } from '../loader/loader.errors';
import type { RunAsPlugin } from '../loader/run-as-plugin';
import { settleWithin } from '../loader/within-bound';
import { Listeners } from '../util/listeners';
import { childForkOptions } from './child-environment';
import type { ChildFrame, PluginRequest, RequestFrame } from './child-frames';
import { childFrameOf, pluginRequestOf } from './child-frames';
import { truncateLogMessage } from './child/child-context';
import { OutputLines } from './output-lines';
import type { CallTarget, ServerMessage, WireError } from './protocol';
import { PROTOCOL_VERSION } from './protocol';
import { fromRootScope } from './root-scope';
import { fromWireError, PluginCallEndedError, PluginProcessBusyError, toWireError } from './wire-errors';

/** How long a plugin's separate process gets to say it has loaded the plugin, before the server ends it (#197). */
export const PLUGIN_PROCESS_LOAD_TIMEOUT_MS = 30_000;

/**
 * How many of a plugin's requests the server answers at once (#197). One
 * more is refused, so a plugin that asks in a loop without waiting can't
 * pile work up on the server.
 */
export const PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS = 32;

/**
 * How long past `PLUGIN_DISPOSE_TIMEOUT_MS` the server waits for a process
 * it asked to dispose, before it ends it (#197). The child bounds its own
 * dispose hooks inside that timeout, so the margin covers only its last
 * frame and the exit itself.
 */
export const PLUGIN_PROCESS_EXIT_MARGIN_MS = 2_000;

/**
 * How long after a process exits the server waits for its output to end
 * before it reports the exit anyway (#197). The pipes close with the
 * process, so this passes only when something else still holds one open.
 */
const OUTPUT_DRAIN_GRACE_MS = 2_000;

/**
 * The reason on the scope the plugin acts in outside every call: its load,
 * and whatever it asks for with no call in progress. Never a user's or a
 * household's, so what runs there acts as the plugin's Server-wide self.
 */
const SERVER_WIDE_SCOPE_REASON = 'plugin-separate-process';

export interface PluginProcessStartInput {
  /** The bundle the process runs (`plugin-child.cjs`), which loads the plugin's own entrypoint. */
  readonly childEntrypoint: string;

  /**
   * The domain events the plugin's manifest declares in `events.emits`. The
   * child refuses an emit of any other name before it is sent, as the
   * server's own context refuses one that arrives all the same.
   */
  readonly emits: readonly string[];

  /** The plugin's entrypoint, by its real path inside `rootDir`. */
  readonly entrypoint: string;

  readonly logger: Logger;

  /** The cap on the process's heap, in MiB. */
  readonly maxOldSpaceMb: number;

  readonly pluginId: string;

  /** The plugin's artifact directory: the one folder the process can read. */
  readonly rootDir: string;

  /**
   * Runs work as the plugin's Server-wide self. The process calls it from
   * the root scope only, where nobody is in scope, so the reason alone says
   * what caused the work.
   */
  readonly runAsPlugin: RunAsPlugin;

  /**
   * The plugin's context on the server. Everything the plugin asks for runs
   * through it, so the declared outbound domains, the outbound HTTP policy
   * and the activity counts (#67) apply as they do in-process.
   */
  readonly serverContext: PluginContext;

  /** Aborting it while the plugin loads ends the process and fails the load with the signal's reason. */
  readonly signal?: AbortSignal;

  readonly slug: string;
}

/** How a plugin's separate process ended: its exit code, or the signal that ended it. */
export interface PluginProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** Runs `work` inside a scope taken earlier, and answers what it returns. */
type Scope = <T>(work: () => T) => T;

/** A call the server made that hasn't settled: who is listening, and the scope they subscribed in. */
interface PendingCall {
  readonly run: Scope;
  readonly subscriber: Subscriber<unknown>;
}

/** A request the server is answering: what stops it, and the call it was made for, or null outside every call. */
interface InFlightRequest {
  readonly callId: number | null;
  readonly controller: AbortController;
}

/** What a load still waiting on the child settles with. */
interface PendingLoad {
  readonly fail: (reason: unknown) => void;
  readonly loaded: (productKind: 'function' | 'object') => void;
}

type ProductKind = 'function' | 'object';
type RequestReply = { ok: true; value: unknown } | { error: WireError; ok: false };
type AnsweredRequest = Exclude<PluginRequest, { kind: 'http.abort' }>;

/**
 * The server's side of one plugin running in a separate process (#197). It
 * forks the child under Node's permission model, with no network of its own
 * and one folder to read, loads the plugin there, and from then on is how
 * the server reaches it: `call` sends a call and answers with what the
 * plugin's code gives back.
 *
 * The child holds no authority. Each thing the plugin's context offers is a
 * request the child sends here, and the server does it through the plugin's
 * own context (`serverContext`): the HTTP client that holds the plugin to its
 * declared outbound domains and the outbound HTTP policy, the event bus that
 * refuses an undeclared emit, the unit settings read for the acting consent
 * unit. So the plugin can do nothing here it couldn't do in-process, and its
 * activity is counted where the work happens, from the server's handling of
 * each request and never from a number the child reports (#67).
 *
 * Whom a request acts for is decided here too. A request names the call the
 * plugin was serving, and runs in the scope that call was subscribed in, so
 * it counts against that call's consent unit. Outside every call it runs as
 * the plugin's Server-wide self. A request for a call that has ended, or
 * never existed, is refused: it is never run as the Server-wide plugin
 * because the plugin named a call the server can't find.
 *
 * Whoever starts the process lends it nothing. It is forked from the root
 * scope, where nobody's actor is in scope, so its frames arrive there: what
 * the plugin does outside every call is attributed to its Server-wide self
 * alone, never also to whoever caused the load. Nothing below acts for the
 * plugin outside a scope it enters on purpose.
 *
 * The process can end at any time: a crash, the heap cap, a signal. When it
 * does, every call still waiting fails with `PluginProcessExitedError`,
 * every request the server was answering is stopped, and `exited` resolves
 * once the child's output has been logged to its last line. What the child
 * writes to stdout and stderr goes to the server's log, a line at a time
 * and cut at `PLUGIN_PROCESS_MAX_LINE_BYTES`.
 */
export class PluginProcess {
  /**
   * Forks the process and loads the plugin in it. Resolves once the child
   * says the plugin's factory has returned. Rejects when the factory fails
   * (with the plugin's own error, by name and code), when the child takes
   * longer than {@link PLUGIN_PROCESS_LOAD_TIMEOUT_MS}, when `signal`
   * aborts, or when the child exits first; the child is ended, and gone, by
   * the time it does.
   *
   * Whatever scope this is called in, the fork and the load run from the
   * root scope: the plugin loads as its Server-wide self, with no trace of
   * the caller.
   */
  static start(input: PluginProcessStartInput): Promise<PluginProcess> {
    return fromRootScope(() => PluginProcess.startFromRootScope(input));
  }

  private static async startFromRootScope(input: PluginProcessStartInput): Promise<PluginProcess> {
    input.signal?.throwIfAborted();
    // The child may read the root by its real path only: Node loads the
    // entrypoint, and what it imports, by real path, which the path of a
    // linked root would not cover.
    const realRootDir = await realpath(input.rootDir);
    input.signal?.throwIfAborted();

    const child = fork(input.childEntrypoint, [], childForkOptions(realRootDir, input.maxOldSpaceMb));
    const pluginProcess = new PluginProcess(child, input);

    try {
      await pluginProcess.load(input);
    } catch (err) {
      pluginProcess.kill();
      await pluginProcess.exited;
      throw err;
    }

    return pluginProcess;
  }

  /** Resolves once the process has exited and its stdout and stderr have been logged to the end. Never rejects. */
  readonly exited: Promise<PluginProcessExit>;

  /** Each call that hasn't settled, by the id the child knows it by. */
  private readonly calls = new Map<number, PendingCall>();

  private readonly declaredEmits: ReadonlySet<string>;

  /** The one disposal, for whoever asks. */
  private disposal: Promise<void> | null = null;

  /** Set once the process has exited and everything waiting on it has been told. */
  private exit: PluginProcessExit | null = null;

  /** Whether the server asked the process to go, so its exit is no surprise. */
  private exitExpected = false;

  private readonly serverContext: PluginContext;
  private loadedProductKind: ProductKind | null = null;

  /** The load, while the child hasn't answered it. */
  private loading: PendingLoad | null = null;

  private readonly logger: Logger;
  private nextCallId = 1;
  private outputDrainGrace: ReturnType<typeof setTimeout> | undefined;
  private readonly pongListeners: Listeners<number>;

  /** Each request the server is answering, by the child's id for it. */
  private readonly requests = new Map<number, InFlightRequest>();

  private resolveExited: (exit: PluginProcessExit) => void = () => undefined;
  private readonly runAsPlugin: RunAsPlugin;
  private readonly slug: string;
  private readonly stderr: OutputLines;
  private readonly stdout: OutputLines;

  /** Whether a frame the server couldn't read has been logged; the first is enough. */
  private unreadableFrameLogged = false;

  private constructor(
    private readonly child: ChildProcess,
    input: PluginProcessStartInput,
  ) {
    this.declaredEmits = new Set(input.emits);
    this.serverContext = input.serverContext;
    this.logger = input.logger;
    this.runAsPlugin = input.runAsPlugin;
    this.slug = input.slug;
    this.pongListeners = new Listeners(
      this.logger,
      () => `Plugin '${this.slug}': a listener for its separate process's pongs failed`,
    );
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
    this.stdout = new OutputLines((line) => this.logger.log(`Plugin '${this.slug}' stdout: ${line}`));
    this.stderr = new OutputLines((line) => this.logger.warn(`Plugin '${this.slug}' stderr: ${line}`));
    this.listen();
  }

  /** What the plugin's factory built: a function the server invokes for a driver, or an object. */
  get productKind(): ProductKind {
    if (this.loadedProductKind === null) {
      throw new Error(`Plugin '${this.slug}' has not loaded in its separate process`);
    }

    return this.loadedProductKind;
  }

  /**
   * Calls the plugin's product, or a driver it handed out. Nothing is sent
   * until the answer is subscribed to. The call carries the actor of the
   * scope it is subscribed in, and keeps that scope: what the plugin asks
   * for while it serves the call runs there, and so does each answer the
   * subscriber gets. Unsubscribing tells the child to stop the call (#1355),
   * stops each request the plugin made for it that is still in flight, and
   * refuses whatever it asks for the call afterwards. A stopped request
   * answers the plugin with `PluginCallEndedError` and frees its place
   * under {@link PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS}, so calls a client
   * cancelled can't hold the places other calls need (#197).
   */
  call(target: CallTarget, op: string, args: unknown[]): Observable<unknown> {
    return new Observable<unknown>((subscriber) => {
      if (this.exit !== null) {
        subscriber.error(new PluginProcessExitedError(this.slug));
        return undefined;
      }

      const id = this.nextCallId;
      this.nextCallId += 1;
      this.calls.set(id, { subscriber, run: AsyncLocalStorage.snapshot() });

      try {
        this.send({ t: 'call', id, target, op, args, actor: this.serverContext.actor.current() });
      } catch (err) {
        // An argument the channel can't carry, or an actor the context can't describe.
        this.calls.delete(id);
        subscriber.error(err);
        return undefined;
      }

      return (): void => {
        // A call that settled is no longer here: only one still running is stopped.
        if (this.calls.delete(id)) {
          this.send({ t: 'unsubscribe', id });
          this.endRequestsOf(id);
        }
      };
    });
  }

  /**
   * Sends the child the server's settings and secrets as they are now. Its
   * owner calls this when either snapshot service says the plugin's were
   * refreshed, so `config.current()` and `secrets.current()` stay as fresh
   * there as they are in-process.
   */
  pushSnapshot(): void {
    try {
      this.send({
        t: 'snapshot',
        config: this.serverContext.config.current(),
        secrets: this.serverContext.secrets.current(),
      });
    } catch (err) {
      logFailure(this.logger, `Plugin '${this.slug}': could not send its separate process a refreshed snapshot`, err);
    }
  }

  /**
   * Asks the plugin to let go and the process to exit (#1686): the child
   * runs the plugin's dispose hooks under bounds of its own, then exits. A
   * process still up after `PLUGIN_DISPOSE_TIMEOUT_MS` and
   * {@link PLUGIN_PROCESS_EXIT_MARGIN_MS} is ended. Resolves once the
   * process is gone, the same for every caller, and never rejects.
   */
  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();

    return this.disposal;
  }

  /** Ends the process at once, with nothing run in it first. */
  kill(): void {
    if (this.exit !== null) {
      return;
    }

    this.exitExpected = true;
    this.child.kill('SIGKILL');
  }

  /** Asks the child to answer with a pong of the same number, which shows its event loop still turns. */
  ping(seq: number): void {
    this.send({ t: 'ping', seq });
  }

  /** Hears each pong the child sends; the function it returns stops that. */
  onPong(listener: (seq: number) => void): () => void {
    return this.pongListeners.add(listener);
  }

  private listen(): void {
    const { child } = this;

    child.stdout?.on('data', (chunk: Buffer) => this.stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.stderr.push(chunk));
    child.on('message', (raw) => this.receive(raw));

    // The channel is all the child is reached by. One that closes it and
    // stays up serves nobody, so it is ended; one already exiting is past
    // being signalled, and its exit reads as it would have.
    child.once('disconnect', () => {
      this.logger.debug(
        `Plugin '${this.slug}': the channel to its separate process closed; ending it if it is still up`,
      );
      child.kill('SIGKILL');
    });

    // 'close' follows 'exit' once stdout and stderr have ended, so the last
    // line is logged before anyone hears of the exit. Should something keep
    // a pipe open, the exit is reported after a grace all the same.
    child.once('exit', (code, signal) => {
      this.outputDrainGrace = setTimeout(() => this.settleExit(code, signal), OUTPUT_DRAIN_GRACE_MS).unref();
    });
    child.once('close', (code, signal) => this.settleExit(code, signal));

    // Without a listener an 'error' would end the server. A process that
    // never started fails its load with the reason and has no exit to wait
    // for; any other error (a signal that couldn't be sent) leaves the
    // process as it was.
    child.on('error', (err) => {
      logFailure(this.logger, `Plugin '${this.slug}': its separate process reported an error`, err);
      if (child.pid === undefined) {
        this.loading?.fail(err);
        this.settleExit(null, null);
      }
    });
  }

  private load(input: PluginProcessStartInput): Promise<void> {
    const { signal } = input;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail(new PluginProcessLoadTimeoutError(this.slug, PLUGIN_PROCESS_LOAD_TIMEOUT_MS)),
        PLUGIN_PROCESS_LOAD_TIMEOUT_MS,
      );
      const onAbort = (): void => fail(signal?.reason);

      /** Ends the wait; false when it had already ended. */
      const settle = (): boolean => {
        if (this.loading === null) {
          return false;
        }

        this.loading = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);

        return true;
      };

      const fail = (reason: unknown): void => {
        if (settle()) {
          reject(reason);
        }
      };

      this.loading = {
        fail,
        loaded: (productKind): void => {
          if (settle()) {
            this.loadedProductKind = productKind;
            resolve();
          }
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        this.send({
          t: 'load',
          v: PROTOCOL_VERSION,
          entrypoint: input.entrypoint,
          identity: { pluginId: input.pluginId, slug: this.slug },
          // The actor the plugin sees outside every call, read in the scope
          // the server answers its requests in then.
          actor: this.runAsPlugin(SERVER_WIDE_SCOPE_REASON, () => this.serverContext.actor.current()),
          config: this.serverContext.config.current(),
          emits: [...this.declaredEmits],
          secrets: this.serverContext.secrets.current(),
        });
      } catch (err) {
        fail(err);
      }
    });
  }

  private async disposeOnce(): Promise<void> {
    if (this.exit !== null) {
      return;
    }

    this.exitExpected = true;
    this.send({ t: 'dispose' });

    // The wait's timer is unref'd: the process itself keeps the server up
    // for as long as this matters.
    const bound = PLUGIN_DISPOSE_TIMEOUT_MS + PLUGIN_PROCESS_EXIT_MARGIN_MS;
    const wait = await settleWithin(() => this.exited, bound);

    if (wait.ended === 'timed-out') {
      this.logger.warn(
        `Plugin '${this.slug}': its separate process did not exit within ${bound} ms of being asked to dispose, ` +
          'so the server ended it',
      );
      this.kill();
      await this.exited;
    }
  }

  /** Sends one frame. A closed channel takes nothing and says so to nobody; a frame it can't clone throws. */
  private send(frame: ServerMessage): void {
    if (this.exit === null) {
      this.child.send(frame, ignoreSendFailure);
    }
  }

  /** Handles one message from the child. Whatever it holds, nothing thrown here reaches the channel's emitter. */
  private receive(raw: unknown): void {
    try {
      this.handle(raw);
    } catch (err) {
      logFailure(this.logger, `Plugin '${this.slug}': handling a frame from its separate process failed`, err);
    }
  }

  private handle(raw: unknown): void {
    // Nothing is done for a plugin whose process is gone. Everything that
    // waited on it has been told, and a request begun now would have nothing
    // left to stop it.
    if (this.exit !== null) {
      return;
    }

    const frame = childFrameOf(raw);

    if (frame === null) {
      if (!this.unreadableFrameLogged) {
        this.unreadableFrameLogged = true;
        this.logger.warn(
          `Plugin '${this.slug}': its separate process sent a frame that isn't part of the protocol; ` +
            'this and any more like it are ignored',
        );
      }

      return;
    }

    switch (frame.t) {
      case 'loaded':
        this.loading?.loaded(frame.productKind);
        return;
      case 'load-failed':
        // After the load has settled it has nothing left to fail.
        this.loading?.fail(fromWireError(frame.error));
        return;
      case 'next': {
        const call = this.pendingCall(frame.id, frame.t);
        call?.run(() => call.subscriber.next(frame.value));
        return;
      }

      case 'error':
        this.settleCall(frame.id, frame.t, (subscriber) => subscriber.error(fromWireError(frame.error)));
        return;
      case 'complete':
        this.settleCall(frame.id, frame.t, (subscriber) => subscriber.complete());
        return;
      case 'request':
        this.serve(frame);
        return;
      case 'log':
        // Cut here too: only the child's own logger cuts, and a plugin can send a frame by hand.
        this.serverContext.logger[frame.level](truncateLogMessage(frame.message));
        return;
      case 'emit':
        this.emit(frame);
        return;
      case 'refusal':
        this.countRefusedEmit(frame);
        return;
      case 'pong':
        this.pongListeners.tell(frame.seq);
        return;
      case 'disposed':
        // The exit that follows is what the server waits for.
        return;
    }
  }

  /** The call a frame answers, or undefined, logged, when no call by that id is waiting. */
  private pendingCall(id: number, frame: string): PendingCall | undefined {
    const call = this.calls.get(id);
    if (call === undefined) {
      this.logger.debug(`Plugin '${this.slug}': ignored a '${frame}' frame for call ${id}, which is not running`);
    }

    return call;
  }

  /** Ends a call with its last frame, delivered in the scope the call was subscribed in. */
  private settleCall(id: number, frame: string, deliver: (subscriber: Subscriber<unknown>) => void): void {
    const call = this.pendingCall(id, frame);
    if (call === undefined) {
      return;
    }

    this.calls.delete(id);
    call.run(() => deliver(call.subscriber));
  }

  /**
   * The scope a frame naming `callId` acts in: that call's, or the plugin's
   * Server-wide self outside every call. Null when the call has ended or
   * never existed, which nothing may act for.
   */
  private scopeOf(callId: number | null): Scope | null {
    if (callId === null) {
      return (work) => this.runAsPlugin(SERVER_WIDE_SCOPE_REASON, work);
    }

    return this.calls.get(callId)?.run ?? null;
  }

  /** Answers one request of the plugin's, or refuses it, with a reply either way so the plugin isn't left waiting. */
  private serve(frame: RequestFrame): void {
    const { id } = frame;
    const request = pluginRequestOf(frame);

    if (request === null) {
      this.reply(id, refusedWith(new TypeError(`The server answers no '${frame.kind}' request of that shape`)));
      return;
    }

    if (request.kind === 'http.abort') {
      // No reply: the plugin's fetch has already rejected with its own signal's reason.
      this.requests.get(id)?.controller.abort();
      return;
    }

    if (this.requests.has(id)) {
      this.logger.debug(`Plugin '${this.slug}': ignored a second request under id ${id}, which is still in flight`);
      return;
    }

    if (this.requests.size >= PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS) {
      this.reply(id, refusedWith(new PluginProcessBusyError()));
      return;
    }

    const scope = this.scopeOf(frame.callId);
    if (scope === null) {
      this.reply(id, refusedWith(new PluginCallEndedError()));
      return;
    }

    const controller = new AbortController();
    this.requests.set(id, { callId: frame.callId, controller });

    // The executor catches a scope that throws before the answer is a promise.
    new Promise((resolve) => resolve(scope(() => this.answer(request, controller.signal)))).then(
      (value) => this.settleRequest(id, controller, { ok: true, value }),
      (err: unknown) => this.settleRequest(id, controller, refusedWith(err)),
    );
  }

  /**
   * Stops each request made for a call the server stopped listening to, and
   * answers the plugin that its call has ended: nothing else would, as the
   * plugin may not have given the request a signal of its own.
   */
  private endRequestsOf(callId: number): void {
    for (const [id, request] of this.requests) {
      if (request.callId !== callId) {
        continue;
      }

      this.requests.delete(id);
      const ended = new PluginCallEndedError();
      request.controller.abort(ended);
      this.reply(id, refusedWith(ended));
    }
  }

  /** Does what a request asks through the plugin's context on the server, in the scope the caller entered. */
  private async answer(request: AnsweredRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.kind) {
      case 'http.fetch': {
        const [url, init] = request.args;
        const response = await this.serverContext.http.fetch(url, {
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the contract types GET and POST only, but a JavaScript plugin can name any method: in-process it reaches the server's HTTP client in capitals, as it does from a separate process (#1083, #197)
          method: (init.method ?? 'GET') as PluginHttpRequest['method'],
          headers: Object.fromEntries(init.headers),
          body: init.body,
          signal,
        });

        return toWireResponse(response);
      }

      case 'config.unit':
        return this.serverContext.config.unit();
      case 'secrets.unit':
        return this.serverContext.secrets.unit();
    }
  }

  /** Replies to a request the server finished answering, unless nobody waits for it any more. */
  private settleRequest(id: number, controller: AbortController, reply: RequestReply): void {
    // Gone already when the process exited, or the call it was made for
    // ended, while the answer was on its way.
    if (this.requests.get(id)?.controller !== controller) {
      return;
    }

    this.requests.delete(id);

    // The plugin stopped waiting when it aborted, and drops a late reply.
    if (!controller.signal.aborted) {
      this.reply(id, reply);
    }
  }

  private reply(id: number, reply: RequestReply): void {
    try {
      this.send({ t: 'reply', id, ...reply });
    } catch (err) {
      // An answer the channel can't carry still answers, as a failure.
      logFailure(this.logger, `Plugin '${this.slug}': could not send its separate process a reply`, err);
      this.send({
        t: 'reply',
        id,
        ...refusedWith(new TypeError('The server could not send its answer to the plugin')),
      });
    }
  }

  /**
   * Emits a domain event the plugin sent, through its context: the event
   * bus refuses, logs and counts an undeclared name there (#67), as it does
   * in-process. The plugin has moved on, so a failure is logged here: a
   * refusal by the context, and a listener's by this.
   */
  private emit(frame: Extract<ChildFrame, { t: 'emit' }>): void {
    const scope = this.scopeOf(frame.callId);
    if (scope === null) {
      this.logger.debug(`Plugin '${this.slug}': dropped an emit for call ${frame.callId}, which has ended`);
      return;
    }

    try {
      scope(() => this.serverContext.events.emit(frame.name, frame.payload));
    } catch (err) {
      if (!(err instanceof PluginEmitNotDeclaredError)) {
        this.logger.warn(
          `Plugin '${this.slug}': an emit from its separate process failed on the server: ${describeThrown(err)}`,
        );
      }
    }
  }

  /**
   * Counts an emit the child refused because the manifest doesn't declare
   * it (#67), the way an in-process refusal is counted: by the plugin's own
   * context, in the scope of the call it came from. The context logs the
   * event name once and counts the refusal under a fixed reason, never
   * under the name, and emits nothing.
   *
   * A refusal that names a declared event is ignored. Handed to the context
   * it would be an emit, and a refusal is no way to make one.
   */
  private countRefusedEmit(frame: Extract<ChildFrame, { t: 'refusal' }>): void {
    if (this.declaredEmits.has(frame.event)) {
      this.logger.debug(`Plugin '${this.slug}': ignored a refusal that names an event its manifest declares`);
      return;
    }

    const scope = this.scopeOf(frame.callId);
    if (scope === null) {
      this.logger.debug(`Plugin '${this.slug}': dropped a refusal for call ${frame.callId}, which has ended`);
      return;
    }

    try {
      scope(() => this.serverContext.events.emit(frame.event, undefined));
    } catch (err) {
      if (!(err instanceof PluginEmitNotDeclaredError)) {
        this.logger.warn(
          `Plugin '${this.slug}': counting an emit its separate process refused failed: ${describeThrown(err)}`,
        );
      }
    }
  }

  /**
   * The process is gone and its output has ended: tells everything that was
   * waiting on it, then resolves `exited`. Runs once, whichever of the
   * process's last events comes first.
   */
  private settleExit(code: number | null, signal: string | null): void {
    if (this.exit !== null) {
      return;
    }

    this.exit = { code, signal };
    clearTimeout(this.outputDrainGrace);
    this.stdout.end();
    this.stderr.end();

    if (this.exitExpected) {
      this.logger.debug(`Plugin '${this.slug}': its separate process exited`);
    } else {
      this.logger.warn(
        `Plugin '${this.slug}': its separate process exited without being asked to ` +
          `(code ${code ?? 'none'}, signal ${signal ?? 'none'})`,
      );
    }

    this.loading?.fail(new PluginProcessExitedError(this.slug));

    const calls = [...this.calls.values()];
    this.calls.clear();
    for (const call of calls) {
      call.run(() => call.subscriber.error(new PluginProcessExitedError(this.slug)));
    }

    const requests = [...this.requests.values()];
    this.requests.clear();
    for (const { controller } of requests) {
      controller.abort(new PluginProcessExitedError(this.slug));
    }

    this.resolveExited(this.exit);
  }
}

function refusedWith(err: unknown): { error: WireError; ok: false } {
  return { ok: false, error: toWireError(err) };
}

/** A frame the closed channel didn't carry: the exit that closed it tells everyone waiting. */
function ignoreSendFailure(): void {
  // Nothing to do.
}
