import type { PluginActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import { PluginCategory } from '@bge/database';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import type { PluginConfigService } from '../config/plugin-config.service';
import { PluginProcessExitedError } from '../context/context.errors';
import { PluginProcessProductMissingError } from '../loader/loader.errors';
import type { PluginStartInput } from '../loader/plugin-starter';
import type { PluginModuleOptions } from '../plugin-module.options';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import type { PluginProcess } from './plugin-process';
import type { PluginProcessFactory, PluginProcessFactoryInput } from './plugin-process.factory';
import type { ProcessSource } from './process-source';
import { SeparateProcessPluginStarter } from './separate-process.starter';

/** A snapshot service's refresh hook, which a spec fires by hand. */
class FakeRefreshes {
  readonly listeners = new Set<(slug: string) => void>();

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

/**
 * The loader's starter for a plugin whose effective execution mode is a
 * separate process (#197): it starts the process through the factory, and
 * answers with what the app's process product for the category builds
 * over it. The process itself is a fake; its own specs fork the real one.
 */
describe('SeparateProcessPluginStarter (#197)', () => {
  const plugin = {
    id: 'plg_acme',
    slug: 'acme-games',
    category: PluginCategory.DataGateway,
  } as Plugin;
  const manifest = { events: { emits: ['plugin.acme-games.synced'], subscribes: [] } } as unknown as PluginManifest;
  const context = { slug: 'acme-games' } as PluginContext;
  const input: PluginStartInput = {
    plugin,
    manifest,
    context,
    rootDir: '/var/lib/bge/plugins/acme-games/0f3a',
    entrypoint: '/var/lib/bge/plugins/acme-games/0f3a/dist/index.js',
  };

  let pluginProcess: jest.Mocked<Pick<PluginProcess, 'dispose' | 'pushSnapshot'>>;
  let processes: { start: jest.Mock<Promise<PluginProcess>, [PluginProcessFactoryInput]> };
  let config: FakeRefreshes;
  let secrets: FakeRefreshes;
  let pluginActorScope: { run: jest.Mock };
  let adapter: jest.Mock<unknown, [ProcessSource]>;

  beforeEach(() => {
    pluginProcess = { dispose: jest.fn().mockResolvedValue(undefined), pushSnapshot: jest.fn() };
    processes = { start: jest.fn().mockResolvedValue(pluginProcess) };
    config = new FakeRefreshes();
    secrets = new FakeRefreshes();
    pluginActorScope = {
      run: jest.fn((_pluginId: string, _unit: unknown, _reason: string, work: () => unknown) => work()),
    };
    adapter = jest.fn().mockReturnValue('what stands for the product');
  });

  const starterWith = (
    options: PluginModuleOptions = buildPluginModuleOptions({
      processRole: 'coordinator',
      processProducts: { [PluginCategory.DataGateway]: adapter },
      separateProcess: { childEntrypoint: '/opt/bge/plugin-child.cjs' },
    }),
  ): SeparateProcessPluginStarter =>
    new SeparateProcessPluginStarter(
      processes as unknown as PluginProcessFactory,
      config as unknown as PluginConfigService,
      secrets as unknown as PluginSecretSnapshotService,
      pluginActorScope as unknown as PluginActorScope,
      options,
    );

  it("starts the plugin's process from its real entrypoint, with its context and declared emits, and answers its category's process product", async () => {
    const started = await starterWith().start(input);

    expect(processes.start).toHaveBeenCalledWith({
      category: PluginCategory.DataGateway,
      slug: 'acme-games',
      pluginId: 'plg_acme',
      rootDir: input.rootDir,
      entrypoint: input.entrypoint,
      emits: ['plugin.acme-games.synced'],
      serverContext: context,
      runAsPlugin: expect.any(Function),
    });
    expect(started.product).toBe('what stands for the product');
    expect(adapter).toHaveBeenCalledTimes(1);

    const [source] = adapter.mock.calls[0];
    expect(source.current()).toBe(pluginProcess);
    expect(source.generation()).toBe(1);
  });

  // Outside every call, the process acts for the plugin as its Server-wide
  // self, as the in-process load does (#60).
  it("runs what the process does for the plugin as the plugin's Server-wide self", async () => {
    await starterWith().start(input);
    const [{ runAsPlugin }] = processes.start.mock.calls[0];

    expect(runAsPlugin('plugin-separate-process', () => 'ran')).toBe('ran');
    expect(pluginActorScope.run).toHaveBeenCalledWith(
      'plg_acme',
      SERVER_PLUGIN_UNIT,
      'plugin-separate-process',
      expect.any(Function),
    );
  });

  // A refresh while the process loads the plugin would otherwise reach it
  // only with the next one, up to the refresh backstop's interval later.
  it('hears a refresh while the process loads, and pushes it once the process has loaded', async () => {
    processes.start.mockImplementation(async () => {
      config.fire('acme-games');

      expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();

      return pluginProcess as unknown as PluginProcess;
    });

    await starterWith().start(input);

    expect(pluginProcess.pushSnapshot).toHaveBeenCalledTimes(1);
  });

  it("pushes each later refresh of the plugin's settings or secrets, and none of another plugin's", async () => {
    await starterWith().start(input);

    config.fire('acme-games');
    secrets.fire('acme-games');
    secrets.fire('another-plugin');

    expect(pluginProcess.pushSnapshot).toHaveBeenCalledTimes(2);
  });

  it('its dispose stops the refreshes and disposes the process, once (#1686)', async () => {
    const started = await starterWith().start(input);

    await Promise.all([started.dispose(), started.dispose()]);
    config.fire('acme-games');

    expect(pluginProcess.dispose).toHaveBeenCalledTimes(1);
    expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();
    expect(config.listeners.size).toBe(0);
    expect(secrets.listeners.size).toBe(0);
  });

  // The loader quarantines the plugin for the failure, as it does any load's.
  it("stops listening for refreshes when the process doesn't start, and the failure stands", async () => {
    const refused = new TypeError('the fixture refuses to load');
    processes.start.mockRejectedValue(refused);

    await expect(starterWith().start(input)).rejects.toBe(refused);

    expect(config.listeners.size).toBe(0);
    expect(secrets.listeners.size).toBe(0);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('stops the process when the process product throws, and the failure stands', async () => {
    const thrown = new Error('the adapter exploded');
    adapter.mockImplementation(() => {
      throw thrown;
    });

    await expect(starterWith().start(input)).rejects.toBe(thrown);

    expect(pluginProcess.dispose).toHaveBeenCalledTimes(1);
    expect(config.listeners.size).toBe(0);
  });

  // The boot refuses a process that loads such a category without one, so
  // only an override in a category that no longer runs apart gets here.
  it('refuses a category with no process product, before any process starts', async () => {
    const starter = starterWith(
      buildPluginModuleOptions({
        processRole: 'coordinator',
        separateProcess: { childEntrypoint: '/opt/bge/plugin-child.cjs' },
      }),
    );

    await expect(starter.start(input)).rejects.toThrow(
      new PluginProcessProductMissingError(PluginCategory.DataGateway, 'coordinator'),
    );
    expect(processes.start).not.toHaveBeenCalled();
    expect(config.listeners.size).toBe(0);
  });

  it('answers as a process that has exited once disposed, so what stands for the plugin sends nothing more', async () => {
    const started = await starterWith().start(input);
    const [source] = adapter.mock.calls[0];

    await started.dispose();

    expect(() => source.current()).toThrow(PluginProcessExitedError);
  });
});
