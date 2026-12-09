import { PluginProcessExitedError } from '../context/context.errors';
import type { PluginProcess } from './plugin-process';

/**
 * Where what stands for a plugin in this process finds the plugin's
 * separate process (#197). `generation` numbers the processes: a source
 * that starts a new process when one ends answers the new one from
 * `current` with a higher number, so what an older process handed out, such
 * as a driver's id, is never sent to a newer one.
 */
export interface ProcessSource {
  /**
   * The process running the plugin now. Throws `PluginProcessExitedError`
   * while none does: once the source is disposed, and from a process's crash
   * until the next one has loaded the plugin.
   */
  current(): PluginProcess;

  /** Lets go of the plugin and its process (#1686). Never rejects; a second call returns the first call's promise. */
  dispose(): Promise<void>;

  /** Which process `current` answers: a higher number for each new one. */
  generation(): number;

  /** The plugin's slug, which the errors of what stands for it name. */
  readonly slug: string;
}

/**
 * Builds what this process registers for a plugin of one category that runs
 * in a separate process (#197): what the category's consumers call, which
 * reaches the process through `source`. The loader runs the category's
 * product check on it, as on an in-process product.
 */
export type ProcessProductAdapter = (source: ProcessSource) => unknown;

/** What says a plugin's settings or secrets were refreshed: the config service and the secret snapshots. */
export interface RefreshNotifier {
  onRefreshed(listener: (slug: string) => void): () => void;
}

/**
 * The refreshes of one plugin's settings and secrets, for its separate
 * process (#197). It listens from before the process loads the plugin, since
 * a refresh while the load is under way would otherwise reach the process
 * only with the next one: a refresh heard before there is a process to push
 * to is pushed once there is. The same holds each time the server starts the
 * plugin's process again: `hold` before the start, `forwardTo` after it.
 */
export class SnapshotRefreshRelay {
  private missed = false;
  private push: (() => void) | null = null;
  private stopped = false;
  private readonly stops: (() => void)[];

  constructor(slug: string, notifiers: readonly RefreshNotifier[]) {
    this.stops = notifiers.map((notifier) =>
      notifier.onRefreshed((refreshed) => {
        if (refreshed === slug) {
          this.heard();
        }
      }),
    );
  }

  /**
   * Pushes each refresh from now on with `push`, and at once one heard while
   * there was nothing to push to. Does nothing once stopped.
   */
  forwardTo(push: () => void): void {
    if (this.stopped) {
      return;
    }

    this.push = push;

    if (this.missed) {
      this.missed = false;
      push();
    }
  }

  /**
   * Pushes nothing until the next `forwardTo`, which pushes at once should a
   * refresh come before it. Called before the plugin's next process starts:
   * that process is sent the settings and secrets as they are then, and
   * would miss a refresh that comes while it loads the plugin.
   */
  hold(): void {
    this.push = null;
  }

  /** Stops listening. Nothing is pushed after this. */
  stop(): void {
    this.stopped = true;
    this.push = null;

    for (const stop of this.stops.splice(0)) {
      stop();
    }
  }

  private heard(): void {
    if (this.push === null) {
      this.missed = true;
      return;
    }

    this.push();
  }
}

export interface SingleProcessSourceInput {
  readonly pluginProcess: PluginProcess;

  /** Pushes the plugin's refreshed settings and secrets to the process, until the source is disposed. */
  readonly refreshes?: SnapshotRefreshRelay;

  readonly slug: string;
}

/**
 * The source of a plugin that runs in one process for as long as it is
 * loaded (#197): its generation never changes. Disposing it stops the
 * refreshes and disposes the process. From then on `current` throws
 * `PluginProcessExitedError`, so what stands for the plugin answers as it
 * would for a process that has exited, and sends nothing to one that is
 * shutting down.
 */
export function singleProcessSource({ pluginProcess, refreshes, slug }: SingleProcessSourceInput): ProcessSource {
  let disposal: Promise<void> | null = null;

  refreshes?.forwardTo(() => pluginProcess.pushSnapshot());

  return {
    current: () => {
      if (disposal !== null) {
        throw new PluginProcessExitedError(slug);
      }

      return pluginProcess;
    },
    generation: () => 1,
    slug,
    dispose: () => {
      if (disposal === null) {
        refreshes?.stop();
        disposal = pluginProcess.dispose();
      }

      return disposal;
    },
  };
}
