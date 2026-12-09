import { PluginProcessExitedError } from '../context/context.errors';
import type { PluginProcess } from './plugin-process';
import type { RefreshNotifier } from './process-source';
import { SnapshotRefreshRelay } from './process-source';
import { singleProcessSource } from './testing/single-process-source.fixture';

/** A refresh notifier a spec fires by hand, and how many listen to it. */
class FakeNotifier implements RefreshNotifier {
  private readonly listeners = new Set<(slug: string) => void>();

  get listening(): number {
    return this.listeners.size;
  }

  fire(slug: string): void {
    for (const listener of [...this.listeners]) {
      listener(slug);
    }
  }

  onRefreshed(listener: (slug: string) => void): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }
}

const fakeProcess = (): jest.Mocked<Pick<PluginProcess, 'dispose' | 'pushSnapshot'>> => ({
  dispose: jest.fn().mockResolvedValue(undefined),
  pushSnapshot: jest.fn(),
});

/**
 * Where what stands for a plugin finds its separate process (#197), and the
 * relay that keeps the process's settings and secrets as fresh as the
 * server's.
 */
describe('singleProcessSource (#197)', () => {
  let config: FakeNotifier;
  let secrets: FakeNotifier;

  beforeEach(() => {
    config = new FakeNotifier();
    secrets = new FakeNotifier();
  });

  it("answers its one process, at one generation for as long as it is loaded, and its plugin's slug", () => {
    const pluginProcess = fakeProcess();
    const source = singleProcessSource({ pluginProcess: pluginProcess as unknown as PluginProcess, slug: 'demo' });

    expect(source.current()).toBe(pluginProcess);
    expect(source.generation()).toBe(1);
    expect(source.generation()).toBe(1);
    expect(source.slug).toBe('demo');
  });

  it("pushes each refresh of its plugin's settings or secrets to the process, and none of another plugin's", () => {
    const pluginProcess = fakeProcess();
    const refreshes = new SnapshotRefreshRelay('demo', [config, secrets]);
    singleProcessSource({ pluginProcess: pluginProcess as unknown as PluginProcess, refreshes, slug: 'demo' });

    config.fire('demo');
    secrets.fire('demo');
    config.fire('another-plugin');

    expect(pluginProcess.pushSnapshot).toHaveBeenCalledTimes(2);
  });

  // The relay listens from before the process starts: a refresh while it
  // loads the plugin would otherwise reach it only with the next one.
  it('pushes a refresh heard before the process started once it has, and only once', () => {
    const pluginProcess = fakeProcess();
    const refreshes = new SnapshotRefreshRelay('demo', [config, secrets]);

    config.fire('demo');
    secrets.fire('demo');
    singleProcessSource({ pluginProcess: pluginProcess as unknown as PluginProcess, refreshes, slug: 'demo' });

    expect(pluginProcess.pushSnapshot).toHaveBeenCalledTimes(1);
  });

  it('pushes nothing when no refresh came before the process started', () => {
    const pluginProcess = fakeProcess();
    const refreshes = new SnapshotRefreshRelay('demo', [config, secrets]);

    singleProcessSource({ pluginProcess: pluginProcess as unknown as PluginProcess, refreshes, slug: 'demo' });

    expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();
  });

  it('its dispose stops the refreshes and disposes the process, once (#1686)', async () => {
    const pluginProcess = fakeProcess();
    const refreshes = new SnapshotRefreshRelay('demo', [config, secrets]);
    const source = singleProcessSource({
      pluginProcess: pluginProcess as unknown as PluginProcess,
      refreshes,
      slug: 'demo',
    });

    const first = source.dispose();
    const second = source.dispose();
    await first;
    config.fire('demo');

    expect(second).toBe(first);
    expect(pluginProcess.dispose).toHaveBeenCalledTimes(1);
    expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();
    expect(config.listening).toBe(0);
    expect(secrets.listening).toBe(0);
  });

  // What stands for the plugin then answers as it would for a process that
  // has exited, and sends nothing to one that is shutting down.
  it('answers as a process that has exited once it is disposed', async () => {
    const source = singleProcessSource({ pluginProcess: fakeProcess() as unknown as PluginProcess, slug: 'demo' });

    await source.dispose();

    expect(() => source.current()).toThrow(new PluginProcessExitedError('demo'));
  });

  it('a relay stopped before any process started stops listening', () => {
    const refreshes = new SnapshotRefreshRelay('demo', [config, secrets]);

    refreshes.stop();

    expect(config.listening).toBe(0);
    expect(secrets.listening).toBe(0);
  });
});

/**
 * The relay across a restart of the plugin's process (#197): the server
 * starts a new process after a crash, and a refresh must reach whichever
 * process runs the plugin, or the next one once it does.
 */
describe('SnapshotRefreshRelay across a restart (#197)', () => {
  let config: FakeNotifier;
  let relay: SnapshotRefreshRelay;

  beforeEach(() => {
    config = new FakeNotifier();
    relay = new SnapshotRefreshRelay('demo', [config]);
  });

  // The new process was sent the settings as they were when it started, so
  // a refresh while it loads the plugin is one it has not seen.
  it('holds a refresh heard while the next process loads the plugin, and pushes it to that one only', () => {
    const [first, next] = [jest.fn(), jest.fn()];
    relay.forwardTo(first);

    relay.hold();
    config.fire('demo');
    config.fire('demo');

    expect(first).not.toHaveBeenCalled();

    relay.forwardTo(next);

    expect(first).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);

    config.fire('demo');

    expect(next).toHaveBeenCalledTimes(2);
  });

  it('pushes nothing to the next process when no refresh came while it loaded the plugin', () => {
    const next = jest.fn();
    relay.forwardTo(jest.fn());

    relay.hold();
    relay.forwardTo(next);

    expect(next).not.toHaveBeenCalled();
  });

  // A start too far along to stop hands its process over after the server
  // let go of the plugin. That process is disposed of, and is sent nothing.
  it('pushes nothing to a process handed over after it stopped, a refresh it held included', () => {
    const late = jest.fn();
    relay.hold();
    config.fire('demo');

    relay.stop();
    relay.forwardTo(late);
    config.fire('demo');

    expect(late).not.toHaveBeenCalled();
    expect(config.listening).toBe(0);
  });
});
