import { SystemActorScope } from '@bge/actor-context';
import { describeThrown, logFailure } from '@bge/logger';
import type { OnApplicationShutdown } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PluginProcessExitedError } from '../context/context.errors';
import { PluginLoadRecorder } from '../loader/plugin-load-recorder.service';
import type { PluginProcess } from './plugin-process';
import type { ProcessSource } from './process-source';

/**
 * How long the server waits before it starts a plugin's separate process
 * again (#197): after the first crash inside
 * {@link PLUGIN_PROCESS_CRASH_WINDOW_MS}, and after the second. The third
 * has no wait, because there the server gives up. Constants, not settings:
 * a server admin has nothing to tune in how a broken plugin is retried.
 */
export const PLUGIN_PROCESS_RESTART_BACKOFF_MS = [1_000, 5_000] as const;

/**
 * How many crashes inside {@link PLUGIN_PROCESS_CRASH_WINDOW_MS} end the
 * restarts (#197): at the last of them the plugin is quarantined.
 */
export const PLUGIN_PROCESS_CRASH_LIMIT = 3;

/** How long a crash counts toward {@link PLUGIN_PROCESS_CRASH_LIMIT} (#197). */
export const PLUGIN_PROCESS_CRASH_WINDOW_MS = 10 * 60_000;

/** How often the server pings a plugin's separate process (#197). */
export const PLUGIN_PROCESS_PING_MS = 5_000;

/**
 * How long a plugin's separate process may leave the server's pings
 * unanswered before the server ends it (#197). A process that answers none
 * for this long has stopped turning its event loop, so no call to it would
 * be answered either.
 */
export const PLUGIN_PROCESS_UNRESPONSIVE_MS = 15_000;

/**
 * How many pings in a row go unanswered in {@link PLUGIN_PROCESS_UNRESPONSIVE_MS}.
 * The server counts pings and not time since the last pong: when the server
 * itself stalls, its timers and the pongs waiting to be read all come due
 * together, and a clock would end a process that had answered every ping.
 */
const UNANSWERED_PINGS_LIMIT = Math.ceil(PLUGIN_PROCESS_UNRESPONSIVE_MS / PLUGIN_PROCESS_PING_MS);

/** The reason on the system actor scope the supervisor writes the plugin load record in. */
const SUPERVISION_SCOPE_REASON = 'plugin-process-supervision';

/**
 * Runs work in the scope this module loaded in, which is the server's
 * startup, where nobody's actor is in scope (#197). A plugin is first
 * started while the server acts for someone, the boot's own system actor or
 * a server admin, and Node hands on a timer or a promise's callback in the
 * scope it was set up in. Run from here, what the supervisor does for the
 * plugin later, a restart or a quarantine days on, carries nothing of
 * whoever first started it.
 */
const fromRootScope = AsyncLocalStorage.snapshot();

/**
 * A plugin's separate process crashed, stopped answering or failed to start
 * `crashes` times inside {@link PLUGIN_PROCESS_CRASH_WINDOW_MS}, so the
 * server stopped starting it (#197). The plugin is quarantined with this as
 * its failure, so the message is what `Plugin.loadError` holds and a server
 * admin reads: it says what happened and where the reasons are, and carries
 * nothing the plugin wrote.
 */
export class PluginProcessCrashedError extends Error {
  override readonly name = 'PluginProcessCrashedError';

  constructor(
    public readonly slug: string,
    public readonly crashes: number,
  ) {
    super(
      `Plugin '${slug}' was stopped: its separate process crashed, stopped answering or failed to start ` +
        `${crashes} times within ${PLUGIN_PROCESS_CRASH_WINDOW_MS / 60_000} minutes. ` +
        "The server's log says why each time.",
    );
  }
}

/**
 * Starts a process for the plugin, and resolves once it has loaded the
 * plugin there. Aborting `signal` ends a start under way, which then
 * rejects. The supervisor calls it for the first process and for each one
 * after a crash.
 */
export type StartPluginProcess = (signal: AbortSignal) => Promise<PluginProcess>;

/** What the supervisor tells whoever asked it to supervise a plugin. */
export interface PluginProcessSupervisionHooks {
  /**
   * Called once, with a {@link PluginProcessCrashedError}, when the plugin's
   * process has crashed {@link PLUGIN_PROCESS_CRASH_LIMIT} times inside the
   * window and the server stops starting it: the plugin is to be
   * quarantined. The plugin's source is disposed by then, and disposing it
   * again from here is safe. A rejection is logged.
   */
  readonly onGiveUp: (err: unknown) => Promise<void>;
}

/** What a supervised plugin borrows from the supervisor. */
interface SupervisionServices {
  readonly logger: Logger;
  readonly recorder: PluginLoadRecorder;
  readonly systemActorScope: SystemActorScope;
}

/**
 * Where a supervised plugin stands.
 * - `starting`: a process is loading the plugin, and none runs it.
 * - `running`: a process runs it.
 * - `backing-off`: its process crashed, and the next one waits to start.
 * - `disposing`: the server is letting go of it.
 * - `disposed`: the server has let go of it, or given up on it. Nothing
 *   starts again.
 */
type SupervisionState = 'backing-off' | 'disposed' | 'disposing' | 'running' | 'starting';

/** A start under way: what stops it, and when it has settled, either way. */
interface Launch {
  readonly settled: Promise<void>;
  readonly stop: AbortController;
}

/** One plugin's supervision: its process now, its crashes, and the start or wait under way. */
class SupervisedPlugin {
  /** The wait before the next start, while backing off. */
  private backoff: NodeJS.Timeout | undefined;

  /** When each crash still inside the window happened, by the clock that never goes back. */
  private crashedAt: number[] = [];

  /** The one disposal, for whoever asks. */
  private disposal: Promise<void> | null = null;

  /** The start under way, which a dispose stops and waits for. Null once it has settled. */
  private launch: Launch | null = null;

  /** How many processes have loaded the plugin: the generation of the one running it. */
  private loads = 0;

  /** The process running the plugin, when one is. */
  private running: PluginProcess | null = null;

  private state: SupervisionState = 'starting';

  /** Stops the pings to the process running the plugin. */
  private stopWatching: () => void = () => undefined;

  constructor(
    private readonly slug: string,
    private readonly start: StartPluginProcess,
    private readonly hooks: PluginProcessSupervisionHooks,
    private readonly services: SupervisionServices,
    /** Takes the plugin out of what the supervisor lets go of at shutdown. */
    private readonly forget: () => void,
  ) {}

  /** How what stands for the plugin finds its process. */
  asSource(): ProcessSource {
    return {
      slug: this.slug,
      current: () => this.current(),
      generation: () => this.loads,
      dispose: () => this.dispose(),
    };
  }

  /**
   * Starts the plugin's first process. It rejects with the start's own
   * failure, which is the load's: nothing ran the plugin yet, so it counts
   * as no crash, nothing starts again, and whoever asked for the plugin
   * hears why it didn't load.
   */
  async begin(): Promise<void> {
    try {
      await this.launchOne();
    } catch (err) {
      this.state = 'disposed';
      this.forget();

      throw err;
    }
  }

  /**
   * Lets go of the plugin, whatever state it is in. Nothing starts after
   * this: a wait before a restart is dropped, a start under way is ended by
   * its signal and waited for, and the process running the plugin is
   * disposed of. Its exit, and any other from here on, counts as no crash.
   * It never rejects, and every call returns the first call's promise, one
   * made from inside `onGiveUp` included.
   */
  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();

    return this.disposal;
  }

  private current(): PluginProcess {
    if (this.running === null) {
      throw new PluginProcessExitedError(this.slug);
    }

    return this.running;
  }

  private async disposeOnce(): Promise<void> {
    // Everything up to the first wait happens as `dispose` is called, so
    // nothing can start or count a crash between the call and its effect.
    this.state = 'disposing';
    clearTimeout(this.backoff);
    this.stopWatching();
    this.launch?.stop.abort(new PluginProcessExitedError(this.slug));

    const { running } = this;
    this.running = null;

    await Promise.all([this.launch?.settled, running?.dispose()]);

    this.state = 'disposed';
    this.forget();
  }

  /** Starts a process, and keeps what stops the start, and tells when it has settled, until it has. */
  private launchOne(): Promise<void> {
    const stop = new AbortController();
    const launched = this.adoptOnceLoaded(stop.signal);
    const launch: Launch = {
      stop,
      settled: launched.then(ignore, ignore).then(() => {
        if (this.launch === launch) {
          this.launch = null;
        }
      }),
    };

    this.launch = launch;

    return launched;
  }

  /**
   * Starts a process, and makes it the one running the plugin once it has
   * loaded it: only then does the generation go up, so nothing is sent to a
   * process still loading. Rejects with the start's failure.
   */
  private async adoptOnceLoaded(signal: AbortSignal): Promise<void> {
    const pluginProcess = await this.start(signal);

    if (this.state !== 'starting') {
      // Let go of while the process loaded the plugin, too late for the
      // signal to end it: nobody else knows of this process.
      await pluginProcess.dispose();

      throw new PluginProcessExitedError(this.slug);
    }

    this.running = pluginProcess;
    this.loads += 1;
    this.state = 'running';

    // The first process's readiness is the loader's to record, once it has
    // registered the plugin. Written before the exit is listened for, so a
    // process already gone is recorded as not ready after this, not before.
    if (this.loads > 1) {
      this.record(true);
    }

    this.watch(pluginProcess);
    void pluginProcess.exited.then(() => this.fromRoot(() => this.exited(pluginProcess)));
  }

  /**
   * Pings the process every {@link PLUGIN_PROCESS_PING_MS}, from the moment
   * it runs the plugin, and ends it once {@link UNANSWERED_PINGS_LIMIT}
   * pings in a row went unanswered. Its exit then counts as a crash, as any
   * exit the server didn't ask for.
   */
  private watch(pluginProcess: PluginProcess): void {
    let unanswered = 0;
    let seq = 0;

    const ping = (): void => {
      seq += 1;
      // Counted before it is sent, so its pong can only ever take it off.
      unanswered += 1;
      pluginProcess.ping(seq);
    };

    const stopPongs = pluginProcess.onPong(() => {
      unanswered = 0;
    });
    const timer = setInterval(
      () =>
        this.fromRoot(() => {
          if (unanswered < UNANSWERED_PINGS_LIMIT) {
            ping();

            return;
          }

          this.stopWatching();
          this.services.logger.warn(
            `Plugin '${this.slug}': its separate process left the server's pings unanswered for ` +
              `${PLUGIN_PROCESS_UNRESPONSIVE_MS} ms, so the server ended it as unresponsive`,
          );
          pluginProcess.kill();
        }),
      PLUGIN_PROCESS_PING_MS,
    );

    // Unref'd: watching a plugin is no reason to keep the server from exiting.
    timer.unref();

    this.stopWatching = (): void => {
      clearInterval(timer);
      stopPongs();
    };

    this.fromRoot(ping);
  }

  /**
   * A process has exited. It has crashed only when it still is the one
   * running the plugin: letting go of the plugin takes that away before the
   * process is asked to go, so an exit the server caused never counts.
   */
  private exited(pluginProcess: PluginProcess): void {
    if (this.running !== pluginProcess) {
      return;
    }

    this.stopWatching();
    this.running = null;
    this.record(false);
    this.crashed();
  }

  /**
   * Counts a crash: the process running the plugin exited unasked, or a
   * restart's start failed. Short of the limit the next process starts
   * after a wait; at the limit the server gives up.
   */
  private crashed(): void {
    const now = performance.now();
    this.crashedAt = [...this.crashedAt.filter((at) => now - at <= PLUGIN_PROCESS_CRASH_WINDOW_MS), now];

    const crashes = this.crashedAt.length;
    const counted =
      `crash ${crashes} of ${PLUGIN_PROCESS_CRASH_LIMIT} within ` +
      `${PLUGIN_PROCESS_CRASH_WINDOW_MS / 60_000} minutes`;

    if (crashes >= PLUGIN_PROCESS_CRASH_LIMIT) {
      this.services.logger.warn(
        `Plugin '${this.slug}': its separate process has gone (${counted}); the server stops starting it`,
      );
      this.giveUp(crashes);

      return;
    }

    // The last wait repeats, should the limit ever outgrow the list of waits.
    const waitMs = PLUGIN_PROCESS_RESTART_BACKOFF_MS[Math.min(crashes, PLUGIN_PROCESS_RESTART_BACKOFF_MS.length) - 1];

    this.state = 'backing-off';
    this.services.logger.warn(
      `Plugin '${this.slug}': its separate process has gone (${counted}); ` +
        `the server starts it again in ${waitMs} ms`,
    );
    this.backoff = setTimeout(() => this.fromRoot(() => this.restart()), waitMs);
    // Unref'd, as the pings are.
    this.backoff.unref();
  }

  /** Starts the next process after a crash. A start that fails, or runs out of time, is a crash too. */
  private restart(): void {
    // Nothing starts for a plugin the server has let go of, whatever became
    // of the wait.
    if (this.state !== 'backing-off') {
      return;
    }

    this.state = 'starting';
    void this.launchOne().catch((err: unknown) => this.fromRoot(() => this.restartFailed(err)));
  }

  private restartFailed(err: unknown): void {
    // Let go of while it started: the start was ended, which is no crash.
    if (this.state !== 'starting') {
      return;
    }

    this.services.logger.warn(
      `Plugin '${this.slug}': its separate process did not start again: ${describeThrown(err)}`,
    );
    this.crashed();
  }

  /**
   * Stops for good. The plugin counts as disposed before `onGiveUp` hears of
   * it, with nothing left to let go of, since each process had exited: the
   * quarantine the hook starts drops the plugin, which disposes this again,
   * and that must find nothing to wait for.
   */
  private giveUp(crashes: number): void {
    this.state = 'disposed';
    this.disposal = Promise.resolve();
    this.forget();

    void this.tellGivenUp(new PluginProcessCrashedError(this.slug, crashes));
  }

  private async tellGivenUp(err: PluginProcessCrashedError): Promise<void> {
    try {
      await this.hooks.onGiveUp(err);
    } catch (hookErr) {
      logFailure(
        this.services.logger,
        `Plugin '${this.slug}': quarantining it after its separate process kept crashing failed`,
        hookErr,
      );
    }
  }

  /**
   * Writes on the plugin load record whether a process runs the plugin,
   * which other processes read before they route to it (#1083). It waits for
   * nothing: a restart doesn't hang on a write, and a write that fails is
   * logged and written again by the recorder's next heartbeat.
   */
  private record(ready: boolean): void {
    const { logger, recorder, systemActorScope } = this.services;
    // An async function, so a throw from the scope or the recorder is the rejection logged below.
    const written = systemActorScope.run(SUPERVISION_SCOPE_REASON, async () =>
      ready ? recorder.markReady(this.slug) : recorder.markNotReady(this.slug),
    );

    written.catch((err: unknown) =>
      logFailure(
        logger,
        `Failed to record that plugin '${this.slug}' is ${ready ? 'ready again' : 'not ready'}; ` +
          'the next heartbeat writes it again',
        err,
      ),
    );
  }

  /**
   * Runs supervision work from the root scope. A throw is logged and goes no
   * further: this runs from timers and promise callbacks, where it would
   * end the server.
   */
  private fromRoot(work: () => void): void {
    fromRootScope(() => {
      try {
        work();
      } catch (err) {
        logFailure(this.services.logger, `Plugin '${this.slug}': supervising its separate process failed`, err);
      }
    });
  }
}

function ignore(): void {
  // Whoever started the process hears of its outcome.
}

/**
 * Keeps each plugin's separate process running (#197). A process that
 * crashes is started again after a wait, and what stands for the plugin
 * finds the new one through the source `supervise` answers. A plugin whose
 * process keeps crashing is given up on and quarantined. A process that
 * stops answering is ended, and counted as crashed.
 *
 * A crash is an exit nobody asked for while a process ran the plugin, or a
 * restart that didn't load it. Crashes count for
 * {@link PLUGIN_PROCESS_CRASH_WINDOW_MS}:
 * - Short of {@link PLUGIN_PROCESS_CRASH_LIMIT}, the next process starts
 *   after the wait {@link PLUGIN_PROCESS_RESTART_BACKOFF_MS} gives that
 *   crash. Until it has loaded the plugin, no process runs it: calls fail
 *   with `PluginProcessExitedError`, and the plugin load record says not
 *   ready, so no other process routes to it.
 * - At the limit nothing starts again, and `onGiveUp` is told.
 *
 * The first start is not supervised that way. Its failure is the plugin's
 * load failing, which `supervise` rejects with.
 *
 * The server letting go of the plugin (an uninstall, a quarantine, a
 * shutdown) can arrive in any state, a wait or a start under way included.
 * From then on nothing starts, and no exit counts as a crash.
 *
 * What it does on its own, a restart, a record write, the quarantine, runs
 * from the root scope, with nothing of whoever first started the plugin
 * (see `fromRootScope`).
 */
@Injectable()
export class PluginProcessSupervisor implements OnApplicationShutdown {
  private readonly logger = new Logger(PluginProcessSupervisor.name);

  /** Every plugin not yet let go of or given up on. */
  private readonly supervised = new Set<SupervisedPlugin>();

  constructor(
    private readonly recorder: PluginLoadRecorder,
    private readonly systemActorScope: SystemActorScope,
  ) {}

  /**
   * Starts the plugin's first process with `start`, and supervises it from
   * then on. Resolves, once that process has loaded the plugin, with the
   * source of whichever process runs it: generation 1 for the first, and one
   * more for each that loads the plugin after a crash. Rejects with the
   * first start's failure, having started nothing else.
   */
  async supervise(
    slug: string,
    start: StartPluginProcess,
    hooks: PluginProcessSupervisionHooks,
  ): Promise<ProcessSource> {
    const supervised: SupervisedPlugin = new SupervisedPlugin(
      slug,
      start,
      hooks,
      { logger: this.logger, recorder: this.recorder, systemActorScope: this.systemActorScope },
      () => this.supervised.delete(supervised),
    );
    this.supervised.add(supervised);

    await fromRootScope(() => supervised.begin());

    return supervised.asSource();
  }

  /**
   * Lets go of every plugin still supervised, together. This runs in
   * `onApplicationShutdown`, as the plugin registry's drop of what is left
   * does: the server still serves until then (#673), and the gateway
   * registry disposes the drivers built from these plugins first (#1686).
   * The registry drops each plugin it holds through the same dispose, so
   * this adds only the plugins it doesn't hold yet.
   */
  async onApplicationShutdown(): Promise<void> {
    await Promise.all([...this.supervised].map((supervised) => supervised.dispose()));
  }
}
