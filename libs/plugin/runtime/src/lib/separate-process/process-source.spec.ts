import { PluginProcessExitedError } from '../context/context.errors';
import type { PluginProcess } from './plugin-process';
import type { RefreshNotifier } from './process-source';
import { singleProcessSource, SnapshotRefreshRelay } from './process-source';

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
