import type { LoadedPlugin } from './plugin-definition';
import { PluginInstanceRegistry } from './plugin-instance-registry';

describe('PluginInstanceRegistry', () => {
  let registry: PluginInstanceRegistry;

  const load = (slug: string, dispose: () => Promise<void> = () => Promise.resolve()): jest.Mock => {
    const hook = jest.fn(dispose);
    registry.register(slug, { slug, dispose: hook } as unknown as LoadedPlugin, { enabled: true });
    return hook;
  };

  beforeEach(() => {
    registry = new PluginInstanceRegistry();
  });

  describe('drop', () => {
    it('unregisters the entry, then disposes it (#1686)', async () => {
      const order: string[] = [];
      const hook = load('acme.demo-sink', async () => {
        order.push(`dispose, registered: ${registry.has('acme.demo-sink')}`);
      });

      await registry.drop('acme.demo-sink');

      expect(hook).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['dispose, registered: false']);
    });

    it('a drop of a slug already being dropped waits for the pending one (#1686)', async () => {
      let release: () => void = () => undefined;
      load('acme.demo-sink', () => new Promise((resolve) => (release = resolve)));
      let secondDone = false;

      const first = registry.drop('acme.demo-sink');
      const second = registry.drop('acme.demo-sink').then(() => {
        secondDone = true;
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(secondDone).toBe(false);

      release();
      await Promise.all([first, second]);

      expect(secondDone).toBe(true);
    });

    it('is a no-op for a slug already dropped', async () => {
      const hook = load('acme.demo-sink');

      await registry.drop('acme.demo-sink');
      await registry.drop('acme.demo-sink');
      await registry.drop('never-loaded');

      expect(hook).toHaveBeenCalledTimes(1);
    });
  });

  it('shutdown disposes every loaded plugin (#1686)', async () => {
    const first = load('first-sink');
    const second = load('second-sink', () => new Promise((resolve) => setTimeout(resolve, 5)));
    const third = load('third-sink');

    await registry.onApplicationShutdown();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);
  });

  it('shutdown waits for a drop already in flight (#1686)', async () => {
    let release: () => void = () => undefined;
    load('acme.demo-sink', () => new Promise((resolve) => (release = resolve)));
    let shutDown = false;

    void registry.drop('acme.demo-sink');
    const shutdown = registry.onApplicationShutdown().then(() => {
      shutDown = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(shutDown).toBe(false);

    release();
    await shutdown;

    expect(shutDown).toBe(true);
  });

  it('shutdown starts every dispose before any settles, so one slow plugin does not hold the rest', async () => {
    let releaseFirst: () => void = () => undefined;
    const first = load('first-sink', () => new Promise((resolve) => (releaseFirst = resolve)));
    const second = load('second-sink');

    const shutdown = registry.onApplicationShutdown();
    await Promise.resolve();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    releaseFirst();
    await shutdown;
  });
});
