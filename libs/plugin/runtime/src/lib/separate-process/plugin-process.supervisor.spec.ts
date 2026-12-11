import type { SystemActorScope } from '@bge/actor-context';
import { Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PluginProcessExitedError, PluginProcessLoadTimeoutError } from '../context/context.errors';
import type { PluginLoadRecorder } from '../loader/plugin-load-recorder.service';
import type { PluginProcess, PluginProcessExit } from './plugin-process';
import {
  PLUGIN_PROCESS_CRASH_LIMIT,
  PLUGIN_PROCESS_CRASH_WINDOW_MS,
  PLUGIN_PROCESS_PING_MS,
  PLUGIN_PROCESS_RESTART_BACKOFF_MS,
  PLUGIN_PROCESS_UNRESPONSIVE_MS,
  PluginProcessCrashedError,
  PluginProcessSupervisor,
} from './plugin-process.supervisor';
import type { ProcessSource } from './process-source';

/**
 * A plugin's separate process as the supervisor sees it. It answers each
 * ping at once until a spec stops it answering, and it exits when it is
 * disposed of or killed, as the real one does.
 */
class FakeProcess {
  readonly dispose = jest.fn(async (): Promise<void> => {
    this.end(null);
    await this.exited;
  });

  readonly exited: Promise<PluginProcessExit>;
  readonly kill = jest.fn((): void => this.end('SIGKILL'));

  /** The number of each ping the supervisor sent. */
  readonly pings: number[] = [];

  /** Whether the process answers a ping. A spec sets it false to hang the process. */
  responsive = true;

  private readonly pongListeners = new Set<(seq: number) => void>();
  private resolveExited: (exit: PluginProcessExit) => void = () => undefined;

  constructor() {
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
  }

  /** Exits without being asked to. */
  crash(): void {
    this.end(null);
  }

  onPong(listener: (seq: number) => void): () => void {
    this.pongListeners.add(listener);

    return () => {
      this.pongListeners.delete(listener);
    };
  }

  ping(seq: number): void {
    this.pings.push(seq);

    if (!this.responsive) {
      return;
    }

    for (const listener of [...this.pongListeners]) {
      listener(seq);
    }
  }

  /** How many still listen for its pongs. */
  pongListenerCount(): number {
    return this.pongListeners.size;
  }

  private end(signal: string | null): void {
    this.resolveExited({ code: signal === null ? 1 : null, signal });
  }
}

const asProcess = (fake: FakeProcess): PluginProcess => fake as unknown as PluginProcess;

/** A start a spec settles by hand, as a process that is still loading the plugin. */
interface PendingStart {
  fail(reason: unknown): void;
  load(fake: FakeProcess): void;
  readonly promise: Promise<PluginProcess>;
}

function pendingStart(): PendingStart {
  let load: PendingStart['load'] = () => undefined;
  let fail: PendingStart['fail'] = () => undefined;
  const promise = new Promise<PluginProcess>((resolve, reject) => {
    load = (fake) => resolve(asProcess(fake));
    fail = reject;
  });

  return { promise, load: (fake) => load(fake), fail: (reason) => fail(reason) };
}

/**
 * The supervisor of a plugin's separate process (#197): it starts the
 * process again after a crash, with a wait that grows, gives up on a plugin
 * whose process keeps crashing, ends a process that stops answering, and
 * lets go of every process at shutdown. The processes here are fakes, and
 * the clock is Jest's.
 */
describe('PluginProcessSupervisor (#197)', () => {
  const SLUG = 'acme-games';

  let recorder: jest.Mocked<Pick<PluginLoadRecorder, 'markNotReady' | 'markReady'>>;
  let scope: { run: jest.Mock };
  let supervisor: PluginProcessSupervisor;
  let start: jest.Mock<Promise<PluginProcess>, [AbortSignal]>;
  let onGiveUp: jest.Mock<Promise<void>, [unknown]>;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    recorder = {
      markNotReady: jest.fn().mockResolvedValue(undefined),
      markReady: jest.fn().mockResolvedValue(undefined),
    };
    scope = { run: jest.fn(<T>(_reason: string, work: () => T): T => work()) };
    supervisor = new PluginProcessSupervisor(
      recorder as unknown as PluginLoadRecorder,
      scope as unknown as SystemActorScope,
    );
    start = jest.fn();
    onGiveUp = jest.fn().mockResolvedValue(undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Lets every promise that can move on do so, with no time passing. */
  const settle = (): Promise<unknown> => jest.advanceTimersByTimeAsync(0);

  /** Supervises the plugin, with `processes` as what each start hands over, in turn. */
  const supervise = (...processes: FakeProcess[]): Promise<ProcessSource> => {
    for (const fake of processes) {
      start.mockResolvedValueOnce(asProcess(fake));
    }

    return supervisor.supervise(SLUG, start, { onGiveUp });
  };

  /** The error the supervisor gave up with. */
  const givenUpWith = (): unknown => onGiveUp.mock.calls[0]?.[0];

  it('keeps to the waits, the crash limit and the ping times the server promises (#197)', () => {
    expect(PLUGIN_PROCESS_RESTART_BACKOFF_MS).toEqual([1_000, 5_000]);
    expect(PLUGIN_PROCESS_CRASH_LIMIT).toBe(3);
    expect(PLUGIN_PROCESS_CRASH_WINDOW_MS).toBe(10 * 60_000);
    expect(PLUGIN_PROCESS_PING_MS).toBe(5_000);
    expect(PLUGIN_PROCESS_UNRESPONSIVE_MS).toBe(15_000);
  });

  // Every crash short of the limit has a wait of its own before the restart.
  it('has one wait for each crash short of the limit', () => {
    expect(PLUGIN_PROCESS_RESTART_BACKOFF_MS).toHaveLength(PLUGIN_PROCESS_CRASH_LIMIT - 1);
  });

  it("answers the process running the plugin, as its first, under the plugin's slug", async () => {
    const first = new FakeProcess();

    const source = await supervise(first);

    expect(source.slug).toBe(SLUG);
    expect(source.current()).toBe(first);
    expect(source.generation()).toBe(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
  });

  it('restarts after 1 s, then 5 s, and quarantines on the third crash within ten minutes (#197)', async () => {
    const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
    const source = await supervise(first, second, third);

    first.crash();
    await jest.advanceTimersByTimeAsync(999);
    expect(start).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(source.current()).toBe(second);

    second.crash();
    await jest.advanceTimersByTimeAsync(4_999);
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(3);
    expect(source.current()).toBe(third);
    expect(onGiveUp).not.toHaveBeenCalled();

    third.crash();
    await settle();

    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(givenUpWith()).toBeInstanceOf(PluginProcessCrashedError);
    expect(givenUpWith()).toMatchObject({ slug: SLUG, crashes: 3 });
    expect(() => source.current()).toThrow(PluginProcessExitedError);

    // Nothing restarts, however long the server waits.
    await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);
    expect(start).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
  });

  // "Not running" is the inventory's word for a plugin a restart of the
  // server won't bring back, which a crash the server recovers from is not.
  it('logs each crash with its count, and what the server does next, without calling the plugin not running', async () => {
    const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
    await supervise(first, second, third);

    first.crash();
    await jest.advanceTimersByTimeAsync(1_000);
    second.crash();
    await jest.advanceTimersByTimeAsync(5_000);
    third.crash();
    await settle();

    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      "Plugin 'acme-games': its separate process has gone (crash 1 of 3 within 10 minutes); the server starts it again in 1000 ms",
      "Plugin 'acme-games': its separate process has gone (crash 2 of 3 within 10 minutes); the server starts it again in 5000 ms",
      "Plugin 'acme-games': its separate process has gone (crash 3 of 3 within 10 minutes); the server stops starting it",
    ]);
  });

  // The message is what `Plugin.loadError` holds, and a server admin reads.
  it('gives up with a message that says what happened, how often and where to look', () => {
    expect(new PluginProcessCrashedError(SLUG, 3).message).toBe(
      "Plugin 'acme-games' was stopped: its separate process crashed, stopped answering or failed to start " +
        "3 times within 10 minutes. The server's log says why each time.",
    );
    expect(new PluginProcessCrashedError(SLUG, 3).name).toBe('PluginProcessCrashedError');
  });

  it("a crash older than the window doesn't count, so the backoff starts again at 1 s", async () => {
    const [first, second, third, fourth] = [new FakeProcess(), new FakeProcess(), new FakeProcess(), new FakeProcess()];
    await supervise(first, second, third, fourth);
    first.crash();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(start).toHaveBeenCalledTimes(2);

    // The first crash is now ten minutes and a second old.
    await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);
    second.crash();
    await jest.advanceTimersByTimeAsync(999);
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(3);

    // And the count starts again with it: the next crash is the second inside the window.
    third.crash();
    await jest.advanceTimersByTimeAsync(4_999);
    expect(start).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(4);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('a crash ten minutes old to the millisecond still counts', async () => {
    const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
    await supervise(first, second, third);
    first.crash();
    await jest.advanceTimersByTimeAsync(1_000);

    await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS - 1_000);
    second.crash();
    await jest.advanceTimersByTimeAsync(1_000);

    // The second crash inside the window waits 5 s, not 1 s.
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it('a restart whose start fails counts as a crash', async () => {
    const first = new FakeProcess();
    start
      .mockResolvedValueOnce(asProcess(first))
      .mockRejectedValueOnce(new Error('the fixture refuses to load'))
      // A start that times out rejects too, with the process's own error.
      .mockRejectedValueOnce(new PluginProcessLoadTimeoutError(SLUG, 30_000));
    const source = await supervisor.supervise(SLUG, start, { onGiveUp });

    first.crash();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();

    // The failed start was the second crash, so the next start waits 5 s.
    await jest.advanceTimersByTimeAsync(4_999);
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(3);

    // And its failure was the third.
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(givenUpWith()).toMatchObject({ slug: SLUG, crashes: 3 });
    expect(source.generation()).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the fixture refuses to load'));
    // The record said not ready from the first crash on: nothing more to write.
    expect(recorder.markNotReady).toHaveBeenCalledTimes(1);
    expect(recorder.markReady).not.toHaveBeenCalled();
  });

  // Nothing ran the plugin yet, so the failure is the load's: whoever asked
  // for the plugin hears why, and quarantines it as any failed load.
  it("fails with the first start's own failure, which is no crash and starts nothing more", async () => {
    const refused = new TypeError('the fixture refuses to load');
    start.mockRejectedValueOnce(refused);

    await expect(supervisor.supervise(SLUG, start, { onGiveUp })).rejects.toBe(refused);
    await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

    expect(start).toHaveBeenCalledTimes(1);
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(recorder.markNotReady).not.toHaveBeenCalled();
  });

  describe('a process that stops answering', () => {
    it('kills a child that misses pongs for 15 s and counts it as a crash', async () => {
      const [hung, next] = [new FakeProcess(), new FakeProcess()];
      hung.responsive = false;
      const source = await supervise(hung, next);

      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_UNRESPONSIVE_MS - 1);
      expect(hung.kill).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      expect(hung.kill).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unresponsive'));
      expect(recorder.markNotReady).toHaveBeenCalledWith(SLUG);

      // Counted as the first crash: the next process starts a second later.
      await jest.advanceTimersByTimeAsync(999);
      expect(start).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledTimes(2);
      expect(source.current()).toBe(next);
    });

    it('pings every 5 s, and never ends a process that answers', async () => {
      const answering = new FakeProcess();
      await supervise(answering);

      await jest.advanceTimersByTimeAsync(4 * PLUGIN_PROCESS_UNRESPONSIVE_MS);

      // One as the process starts running the plugin, then one each 5 s.
      expect(answering.pings).toHaveLength(1 + (4 * PLUGIN_PROCESS_UNRESPONSIVE_MS) / PLUGIN_PROCESS_PING_MS);
      expect(answering.kill).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(1);
    });

    it('a pong starts the count again', async () => {
      const slow = new FakeProcess();
      await supervise(slow, new FakeProcess());

      // Two pings go unanswered, and the third is answered.
      slow.responsive = false;
      await jest.advanceTimersByTimeAsync(2 * PLUGIN_PROCESS_PING_MS);
      slow.responsive = true;
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_PING_MS);

      // From there the process has 15 s of unanswered pings again.
      slow.responsive = false;
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_UNRESPONSIVE_MS);
      expect(slow.kill).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_PING_MS);
      expect(slow.kill).toHaveBeenCalledTimes(1);
    });

    it('stops pinging a process that has exited, and listening for its pongs', async () => {
      const first = new FakeProcess();
      await supervise(first, new FakeProcess());
      first.crash();
      await settle();
      const pinged = first.pings.length;

      await jest.advanceTimersByTimeAsync(4 * PLUGIN_PROCESS_PING_MS);

      expect(first.pings).toHaveLength(pinged);
      expect(first.pongListenerCount()).toBe(0);
    });
  });

  describe('the plugin load record', () => {
    it('says not ready at a crash, and ready again once the new process has loaded the plugin (#1083)', async () => {
      const [first, second] = [new FakeProcess(), new FakeProcess()];
      const restart = pendingStart();
      start.mockResolvedValueOnce(asProcess(first)).mockReturnValueOnce(restart.promise);
      await supervisor.supervise(SLUG, start, { onGiveUp });

      // The load's own readiness is the loader's to record.
      expect(recorder.markReady).not.toHaveBeenCalled();

      first.crash();
      await settle();
      expect(recorder.markNotReady).toHaveBeenCalledTimes(1);
      expect(recorder.markNotReady).toHaveBeenCalledWith(SLUG);

      await jest.advanceTimersByTimeAsync(1_000);
      expect(recorder.markReady).not.toHaveBeenCalled();

      restart.load(second);
      await settle();
      expect(recorder.markReady).toHaveBeenCalledTimes(1);
      expect(recorder.markReady).toHaveBeenCalledWith(SLUG);
    });

    // A process can be gone by the time the server hears it loaded the
    // plugin. The record must end as not ready, whichever the server learns
    // of first.
    it('ends as not ready for a new process that had exited by the time it was heard to have loaded', async () => {
      const [first, gone] = [new FakeProcess(), new FakeProcess()];
      const written: string[] = [];
      recorder.markReady.mockImplementation(async () => {
        written.push('ready');
      });
      recorder.markNotReady.mockImplementation(async () => {
        written.push('not ready');
      });
      gone.crash();
      await supervise(first, gone);

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      expect(written).toEqual(['not ready', 'ready', 'not ready']);
    });

    it('writes it in a system actor scope of its own', async () => {
      const [first, second] = [new FakeProcess(), new FakeProcess()];
      await supervise(first, second);

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      expect(scope.run.mock.calls.map(([reason]) => reason)).toEqual([
        'plugin-process-supervision',
        'plugin-process-supervision',
      ]);
    });

    it('a failed write is logged and holds nothing up: the heartbeat writes it again', async () => {
      const [first, second] = [new FakeProcess(), new FakeProcess()];
      recorder.markNotReady.mockRejectedValue(new Error('db blip'));
      recorder.markReady.mockRejectedValue(new Error('db blip'));
      const source = await supervise(first, second);

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      expect(source.current()).toBe(second);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to record that plugin 'acme-games' is not ready"),
        expect.anything(),
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to record that plugin 'acme-games' is ready again"),
        expect.anything(),
      );
    });
  });

  describe('letting go', () => {
    it('dispose during backoff starts nothing', async () => {
      const first = new FakeProcess();
      const source = await supervise(first, new FakeProcess());
      first.crash();
      await settle();

      await source.dispose();
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

      expect(start).toHaveBeenCalledTimes(1);
      expect(onGiveUp).not.toHaveBeenCalled();
      expect(() => source.current()).toThrow(PluginProcessExitedError);
    });

    // A start too far along for its signal to stop still hands over a
    // process, which nobody would ever let go of.
    it('dispose during start kills the new child', async () => {
      const [first, late] = [new FakeProcess(), new FakeProcess()];
      const restart = pendingStart();
      start.mockResolvedValueOnce(asProcess(first)).mockReturnValueOnce(restart.promise);
      const source = await supervisor.supervise(SLUG, start, { onGiveUp });
      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      const [signal] = start.mock.calls[1];
      expect(signal.aborted).toBe(false);

      const disposed = source.dispose();

      // The start's signal ends the process while it still loads the plugin.
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBeInstanceOf(PluginProcessExitedError);

      restart.load(late);
      await disposed;

      expect(late.dispose).toHaveBeenCalledTimes(1);
      expect(() => source.current()).toThrow(PluginProcessExitedError);
      expect(source.generation()).toBe(1);
      expect(recorder.markReady).not.toHaveBeenCalled();
      expect(late.pings).toEqual([]);
    });

    it('dispose during start waits for the start its signal stopped, which is no crash', async () => {
      const first = new FakeProcess();
      const restart = pendingStart();
      start.mockResolvedValueOnce(asProcess(first)).mockImplementationOnce((signal) => {
        // As the real start does: it ends the process, and only then rejects.
        signal.addEventListener('abort', () => setTimeout(() => restart.fail(signal.reason), 50));

        return restart.promise;
      });
      const source = await supervisor.supervise(SLUG, start, { onGiveUp });
      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      let disposed = false;
      const disposal = source.dispose().then(() => {
        disposed = true;
      });
      await jest.advanceTimersByTimeAsync(49);
      expect(disposed).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await disposal;

      // No wait for another start was set up for it.
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);
      expect(start).toHaveBeenCalledTimes(2);
      expect(onGiveUp).not.toHaveBeenCalled();
    });

    // It would be the third crash, and the plugin would be quarantined for
    // the server's own doing.
    it('a start ended by dispose after two crashes quarantines nothing', async () => {
      const [first, second] = [new FakeProcess(), new FakeProcess()];
      const restart = pendingStart();
      start
        .mockResolvedValueOnce(asProcess(first))
        .mockResolvedValueOnce(asProcess(second))
        .mockImplementationOnce((signal) => {
          signal.addEventListener('abort', () => restart.fail(signal.reason));

          return restart.promise;
        });
      const source = await supervisor.supervise(SLUG, start, { onGiveUp });
      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);
      expect(start).toHaveBeenCalledTimes(3);

      await source.dispose();
      await settle();

      expect(onGiveUp).not.toHaveBeenCalled();
    });

    // The rule holds where a process is started, whatever became of the
    // wait: here the wait's own callback is run by hand after the dispose.
    it('a wait that comes due for a plugin already let go of starts nothing', async () => {
      const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
      const first = new FakeProcess();
      const source = await supervise(first, new FakeProcess());
      first.crash();
      await settle();
      const wait = setTimeoutSpy.mock.calls.find(([, ms]) => ms === PLUGIN_PROCESS_RESTART_BACKOFF_MS[0]);
      expect(wait).toBeDefined();

      await source.dispose();
      wait?.[0]();
      await settle();

      expect(start).toHaveBeenCalledTimes(1);
    });

    it('an exit during dispose is not a crash and quarantines nothing', async () => {
      const running = new FakeProcess();
      let finishDispose: () => void = () => undefined;
      running.dispose.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishDispose = resolve;
          }),
      );
      const source = await supervise(running, new FakeProcess());

      const disposed = source.dispose();
      running.crash();
      await settle();
      finishDispose();
      await disposed;
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

      expect(start).toHaveBeenCalledTimes(1);
      expect(recorder.markNotReady).not.toHaveBeenCalled();
      expect(onGiveUp).not.toHaveBeenCalled();
    });

    it('disposes of the process running the plugin, once, and counts its exit as no crash', async () => {
      const running = new FakeProcess();
      const source = await supervise(running, new FakeProcess());

      const [first, second] = [source.dispose(), source.dispose()];
      await Promise.all([first, second]);
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

      expect(first).toBe(second);
      expect(running.dispose).toHaveBeenCalledTimes(1);
      // Its start settled long ago: the process is asked to go, not ended.
      expect(start.mock.calls[0][0].aborted).toBe(false);
      expect(running.pongListenerCount()).toBe(0);
      expect(start).toHaveBeenCalledTimes(1);
      expect(recorder.markNotReady).not.toHaveBeenCalled();
      expect(() => source.current()).toThrow(PluginProcessExitedError);
    });

    it.each([
      ['while a process runs it', async (): Promise<void> => undefined],
      [
        'while it waits to start again',
        async (running: FakeProcess): Promise<void> => {
          running.crash();
          await settle();
        },
      ],
    ])('leaves no timer behind for a plugin let go of %s', async (_when, arrange) => {
      const running = new FakeProcess();
      const source = await supervise(running, new FakeProcess());
      await arrange(running);
      expect(jest.getTimerCount()).toBe(1);

      await source.dispose();

      expect(jest.getTimerCount()).toBe(0);
    });

    it('leaves no timer behind for a plugin it gave up on', async () => {
      const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
      await supervise(first, second, third);

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);
      third.crash();
      await settle();

      expect(onGiveUp).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    // Giving up quarantines the plugin, which drops it, which disposes its
    // source: the dispose that started the quarantine must not wait on it.
    it('dispose re-entered from onGiveUp finishes once', async () => {
      const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
      const source = await supervise(first, second, third);
      const reentered: Promise<void>[] = [];
      let quarantined = false;
      onGiveUp.mockImplementation(async () => {
        reentered.push(source.dispose(), source.dispose());
        await Promise.all(reentered);
        quarantined = true;
      });

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);
      third.crash();
      await settle();

      expect(quarantined).toBe(true);
      expect(onGiveUp).toHaveBeenCalledTimes(1);
      expect(reentered[0]).toBe(reentered[1]);
      expect(source.dispose()).toBe(reentered[0]);
      // Each process had exited already: there was none left to dispose of.
      expect(third.dispose).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);
      expect(start).toHaveBeenCalledTimes(3);
    });

    // Giving up is the disposal already: a dispose from inside onGiveUp has
    // nothing left to do. The start that failed last settled a moment ago,
    // and its signal is left alone.
    it('a dispose from onGiveUp after a restart that failed ends nothing more', async () => {
      const [first, second] = [new FakeProcess(), new FakeProcess()];
      start
        .mockResolvedValueOnce(asProcess(first))
        .mockResolvedValueOnce(asProcess(second))
        .mockRejectedValueOnce(new Error('the fixture refuses to load'));
      const source = await supervisor.supervise(SLUG, start, { onGiveUp });
      // Called as the hook is, before anything else can run.
      onGiveUp.mockImplementation(() => source.dispose());

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);

      expect(onGiveUp).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(3);
      expect(start.mock.calls[2][0].aborted).toBe(false);
    });

    it('logs a quarantine that fails, and still starts nothing', async () => {
      const [first, second, third] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
      await supervise(first, second, third);
      onGiveUp.mockRejectedValue(new Error('the row could not be written'));

      first.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);
      third.crash();
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

      expect(error).toHaveBeenCalledWith(expect.stringContaining('the row could not be written'), expect.anything());
      expect(start).toHaveBeenCalledTimes(3);
    });
  });

  describe('at shutdown', () => {
    it('kills every child at shutdown', async () => {
      const [running, other, crashed] = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
      const restarting = pendingStart();
      const starts = {
        other: jest.fn<Promise<PluginProcess>, [AbortSignal]>().mockResolvedValueOnce(asProcess(other)),
        backingOff: jest.fn<Promise<PluginProcess>, [AbortSignal]>().mockResolvedValueOnce(asProcess(crashed)),
        restarting: jest
          .fn<Promise<PluginProcess>, [AbortSignal]>()
          .mockResolvedValueOnce(asProcess(new FakeProcess()))
          .mockImplementationOnce((signal) => {
            signal.addEventListener('abort', () => restarting.fail(signal.reason));

            return restarting.promise;
          }),
      };
      // Held open, so the others are seen to be let go of beside it.
      let finishDispose: () => void = () => undefined;
      running.dispose.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishDispose = resolve;
          }),
      );
      await supervise(running);
      await supervisor.supervise('other-games', starts.other, { onGiveUp });
      // One whose process is starting again, and one that still waits to.
      const restartingSource = await supervisor.supervise('restarting-games', starts.restarting, { onGiveUp });
      (restartingSource.current() as unknown as FakeProcess).crash();
      await jest.advanceTimersByTimeAsync(1_000);
      await supervisor.supervise('crashed-games', starts.backingOff, { onGiveUp });
      crashed.crash();
      await settle();

      const shutdown = supervisor.onApplicationShutdown();
      await settle();

      expect(running.dispose).toHaveBeenCalledTimes(1);
      expect(other.dispose).toHaveBeenCalledTimes(1);
      expect(starts.restarting.mock.calls[1][0].aborted).toBe(true);

      finishDispose();
      await shutdown;
      await jest.advanceTimersByTimeAsync(PLUGIN_PROCESS_CRASH_WINDOW_MS);

      expect(starts.backingOff).toHaveBeenCalledTimes(1);
      expect(starts.restarting).toHaveBeenCalledTimes(2);
      expect(onGiveUp).not.toHaveBeenCalled();
    });

    it('lets go of nothing twice: a plugin already disposed of or given up on is no longer supervised', async () => {
      const disposedOf = new FakeProcess();
      const source = await supervise(disposedOf);
      await source.dispose();

      await supervisor.onApplicationShutdown();

      expect(disposedOf.dispose).toHaveBeenCalledTimes(1);
    });

    // The plugin loads in the bootstrap hooks, which Nest finishes before it
    // runs this one, so this is a guard and no path the server takes today.
    it('ends a first start under way, whose supervise call then fails', async () => {
      const first = pendingStart();
      start.mockImplementationOnce((signal) => {
        signal.addEventListener('abort', () => first.fail(signal.reason));

        return first.promise;
      });
      const supervising = supervisor.supervise(SLUG, start, { onGiveUp });
      const failed = expect(supervising).rejects.toBeInstanceOf(PluginProcessExitedError);
      await settle();

      await supervisor.onApplicationShutdown();

      await failed;
      expect(onGiveUp).not.toHaveBeenCalled();
    });
  });

  it('the generation goes up only when a new child has loaded', async () => {
    const [first, second] = [new FakeProcess(), new FakeProcess()];
    const restart = pendingStart();
    start.mockResolvedValueOnce(asProcess(first)).mockReturnValueOnce(restart.promise);
    const source = await supervisor.supervise(SLUG, start, { onGiveUp });
    expect(source.generation()).toBe(1);

    // Backing off: no process runs the plugin, and none is the newer one yet.
    first.crash();
    await settle();
    expect(source.generation()).toBe(1);
    expect(() => source.current()).toThrow(PluginProcessExitedError);

    // Starting: the new process still loads the plugin.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(source.generation()).toBe(1);
    expect(() => source.current()).toThrow(PluginProcessExitedError);

    restart.load(second);
    await settle();
    expect(source.generation()).toBe(2);
    expect(source.current()).toBe(second);
  });

  // Whoever first started the plugin, a server admin switching it on, say,
  // lends nothing to what the supervisor does for it afterwards: a restart
  // days later, its record writes and the quarantine all start from the root
  // scope, where nobody's actor is in scope (#197).
  it('supervises from the root scope, with nothing of whoever started the plugin or turns the clock', async () => {
    const inScope = new AsyncLocalStorage<string>();
    const seen: Record<string, string | undefined> = {};
    const recordWrites: (string | undefined)[] = [];
    const processes = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
    let started = 0;
    start.mockImplementation(async () => {
      started += 1;
      seen[`start ${started}`] = inScope.getStore();

      return asProcess(processes[started - 1]);
    });
    scope.run.mockImplementation(<T>(_reason: string, work: () => T): T => {
      recordWrites.push(inScope.getStore());

      return work();
    });
    onGiveUp.mockImplementation(async () => {
      seen['give up'] = inScope.getStore();
    });

    await inScope.run('a server admin', () => supervisor.supervise(SLUG, start, { onGiveUp }));
    await inScope.run('whoever turns the clock', async () => {
      processes[0].crash();
      await jest.advanceTimersByTimeAsync(1_000);
      processes[1].crash();
      await jest.advanceTimersByTimeAsync(5_000);
      processes[2].crash();
      await settle();
    });

    expect(seen).toEqual({
      'start 1': undefined,
      'start 2': undefined,
      'start 3': undefined,
      'give up': undefined,
    });
    // Three crashes and two restarts: each not-ready and ready write.
    expect(recordWrites).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});
