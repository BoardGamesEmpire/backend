import type { PluginActorView } from '@boardgamesempire/plugin-contract';
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
import { pluginFactoryOf } from '../../loader/plugin-factory-of';
import type { ChildMessage, WireError } from '../protocol';
import { PROTOCOL_VERSION } from '../protocol';
import { toWireError } from '../wire-errors';
import { ChildCalls } from './child-calls';
import type { CallScope, SendFrame } from './child-context';
import { ChildContext, describeThrown, truncateLogMessage } from './child-context';
import type { CallFrame, LoadFrame, RefusedFrame } from './server-frames';
import { refusedFrameOf, serverMessageOf } from './server-frames';

/** How long the child waits for its last frame to reach the server before it exits regardless (#197). */
export const EXIT_FLUSH_FALLBACK_MS = 1_000;

/** The parts of a forked child's `process` the bootstrap uses. `process` fits it; a spec passes a fake. */
export interface ChildProcessPort {
  exit(code: number): void;
  on(event: string, listener: (value: unknown) => void): unknown;
  once(event: string, listener: () => void): unknown;

  /** There only in a process forked with an IPC channel. */
  send?(message: ChildMessage, callback: (error: Error | null) => void): boolean;
}

/** Imports the plugin's entrypoint by its file URL. In the bundle it is Node's own `import()`. */
export type ModuleImporter = (url: string) => Promise<Record<string, unknown>>;

type RawSend = (message: ChildMessage, callback: (error: Error | null) => void) => boolean;

/**
 * Starts a plugin's separate process (#197) on `port`: it waits for the
 * server's `load`, imports the plugin, builds its context and runs its
 * factory, then serves the server's calls until `dispose` or until the IPC
 * channel closes.
 *
 * `send`, `exit`, `on` and `once` are taken before any of the plugin's code
 * runs, so a plugin that replaces `process.send` or `process.exit` can't cut
 * the channel or keep the process from exiting. A closed channel exits the
 * process at once. An uncaught exception or an unhandled rejection is logged
 * to the server and exits it with 1, after that line has been sent.
 */
export function startChild(port: ChildProcessPort, importModule: ModuleImporter): void {
  const rawSend = port.send?.bind(port);
  const exit = port.exit.bind(port);
  const on = port.on.bind(port);
  const once = port.once.bind(port);

  if (rawSend === undefined) {
    throw new Error("A plugin's separate process needs an IPC channel: the server forks it with one");
  }

  const child = new PluginChild(rawSend, exit, importModule);

  once('disconnect', () => child.exitAfterFlush(0));
  on('uncaughtException', (err) => child.crash('An uncaught exception', err));
  on('unhandledRejection', (reason) => child.crash('An unhandled rejection', reason));
  on('message', (message) => child.receive(message));
}

/** One plugin's process: what it loaded, and what the server is calling. */
class PluginChild {
  private calls: ChildCalls | null = null;
  private context: ChildContext | null = null;
  private disposing = false;
  private exited = false;
  private exiting = false;
  private loadActor: PluginActorView | null = null;
  private loadStarted = false;
  private readonly scope = new AsyncLocalStorage<CallScope>();

  /**
   * The send the context and the calls keep for as long as the plugin runs.
   * It is built here, not in `load`: a closure made there would keep `load`'s
   * variables, the load frame among them, and with it the plugin's first
   * secrets after a snapshot has replaced them (#197).
   */
  private readonly sendFrame: SendFrame = (frame) => this.send(frame);

  constructor(
    private readonly rawSend: RawSend,
    private readonly exit: (code: number) => void,
    private readonly importModule: ModuleImporter,
  ) {}

  receive(raw: unknown): void {
    const message = serverMessageOf(raw);

    if (message === null) {
      this.log('warn', "Refused a message from the server that isn't part of the plugin process protocol");
      this.answerRefused(refusedFrameOf(raw));
      return;
    }

    switch (message.t) {
      case 'protocol-mismatch':
        this.send({
          t: 'load-failed',
          error: toWireError(
            new Error(
              `The plugin's process speaks protocol version ${PROTOCOL_VERSION}, ` +
                `and the server sent version ${String(message.v)}`,
            ),
          ),
        });
        return;
      case 'load':
        void this.load(message);
        return;
      case 'call':
        this.call(message);
        return;
      case 'unsubscribe':
        this.calls?.unsubscribe(message.id);
        return;
      case 'snapshot':
        this.context?.applySnapshot(message);
        return;
      case 'reply':
        this.context?.settle(message);
        return;
      case 'dispose':
        void this.dispose();
        return;
      case 'ping':
        this.send({ t: 'pong', seq: message.seq });
        return;
    }
  }

  /** Logs what ended the process and exits with 1 once the line is sent. */
  crash(what: string, err: unknown): void {
    this.exitAfterFlush(1, {
      t: 'log',
      level: 'error',
      message: truncateLogMessage(`${what} ended the plugin's process: ${describeThrown(err)}`),
    });
  }

  /**
   * Exits with `code` once `lastFrame` has reached the channel, or after
   * {@link EXIT_FLUSH_FALLBACK_MS} if it never does; at once with no frame to
   * send. The first call decides; later ones change nothing.
   */
  exitAfterFlush(code: number, lastFrame?: ChildMessage): void {
    if (this.exiting) {
      return;
    }

    this.exiting = true;

    if (lastFrame === undefined) {
      this.exitOnce(code);
      return;
    }

    // Unref'd: the fallback is for a write that hangs, not a reason to stay up.
    setTimeout(() => this.exitOnce(code), EXIT_FLUSH_FALLBACK_MS).unref();

    try {
      this.rawSend(lastFrame, () => this.exitOnce(code));
    } catch {
      this.exitOnce(code);
    }
  }

  private async load(frame: LoadFrame): Promise<void> {
    if (this.loadStarted) {
      this.send({
        t: 'load-failed',
        error: toWireError(new Error("The plugin's process has already loaded its plugin")),
      });
      return;
    }

    this.loadStarted = true;
    this.loadActor = frame.actor;
    const context = new ChildContext({
      identity: frame.identity,
      loadActor: frame.actor,
      scope: this.scope,
      send: this.sendFrame,
      config: frame.config,
      emits: frame.emits,
      secrets: frame.secrets,
    });
    this.context = context;

    let product: unknown;
    try {
      // The import runs the module's own top-level code, so it runs in the
      // load scope with the factory: as the plugin's Server-wide self.
      product = await this.scope.run(this.loadScope(), async () => {
        const namespace = await this.importModule(pathToFileURL(frame.entrypoint).href);

        return pluginFactoryOf(frame.identity.slug, namespace)(context.pluginContext);
      });
    } catch (err) {
      this.send({ t: 'load-failed', error: toWireError(err) });
      return;
    }

    if (this.disposing) {
      return;
    }

    this.calls = new ChildCalls({ product, scope: this.scope, send: this.sendFrame });
    this.send({ t: 'loaded', productKind: typeof product === 'function' ? 'function' : 'object' });
  }

  /**
   * Answers what waits on a frame the child couldn't read, so nothing waits
   * out a bound for it: a load fails, a call answers error, and the plugin's
   * request a reply was for rejects (#197).
   */
  private answerRefused(refused: RefusedFrame | null): void {
    if (refused === null) {
      return;
    }

    const error = (what: string): WireError =>
      toWireError(new TypeError(`The plugin's process couldn't read the server's ${what}`));

    switch (refused.t) {
      case 'load':
        this.send({ t: 'load-failed', error: error('load') });
        return;
      case 'call':
        this.send({ t: 'error', id: refused.id, error: error('call') });
        return;
      case 'reply':
        this.context?.settle({ t: 'reply', id: refused.id, ok: false, error: error('reply') });
        return;
    }
  }

  private call(frame: CallFrame): void {
    if (this.calls === null) {
      this.send({
        t: 'error',
        id: frame.id,
        error: toWireError(new Error("The plugin's process hasn't loaded its plugin")),
      });
      return;
    }

    this.calls.call(frame);
  }

  /** Disposes each driver and then the product, as the plugin's Server-wide self, then says so and exits (#1686). */
  private async dispose(): Promise<void> {
    if (this.disposing) {
      return;
    }

    this.disposing = true;
    const { calls } = this;

    try {
      if (calls !== null) {
        await this.scope.run(this.loadScope(), () => calls.disposeAll());
      }
    } finally {
      this.exitAfterFlush(0, { t: 'disposed' });
    }
  }

  private loadScope(): CallScope {
    return { callId: null, actor: this.loadActor };
  }

  /**
   * Sends a frame. A closed channel reports to the callback rather than
   * throwing, and the process is exiting then anyway; a frame the channel
   * can't clone throws to the caller.
   */
  private send(frame: ChildMessage): void {
    this.rawSend(frame, ignoreSendFailure);
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    this.send({ t: 'log', level, message });
  }

  private exitOnce(code: number): void {
    if (this.exited) {
      return;
    }

    this.exited = true;
    this.exit(code);
  }
}

/** A frame the closed channel didn't carry: nothing is listening to be told. */
function ignoreSendFailure(): void {
  // Nothing to do.
}
