import { PluginActorScope, SERVER_PLUGIN_UNIT, SystemActorScope } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import { PluginCategory } from '@bge/database';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PluginConfigService } from '../config/plugin-config.service';
import { PluginProcessExitedError } from '../context/context.errors';
import { PluginProcessProductMissingError } from '../loader/loader.errors';
import { PluginLoadRecorder } from '../loader/plugin-load-recorder.service';
import { PluginLoaderService } from '../loader/plugin-loader.service';
import type { PluginStarter, PluginStartInput } from '../loader/plugin-starter';
import { SEPARATE_PROCESS_PLUGIN_STARTER } from '../loader/plugin-starter';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import type { PluginProcess, PluginProcessExit } from './plugin-process';
import type { PluginProcessFactoryInput } from './plugin-process.factory';
import { PluginProcessFactory } from './plugin-process.factory';
import { PluginProcessCrashedError, PluginProcessSupervisor } from './plugin-process.supervisor';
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
 * A plugin's separate process as the starter and the supervisor see it: it
 * answers each ping, and exits when it is disposed of or made to crash.
 */
class FakeProcess {
  readonly dispose = jest.fn(async (): Promise<void> => this.end());
  readonly exited: Promise<PluginProcessExit>;
  readonly kill = jest.fn((): void => this.end());
  readonly pushSnapshot = jest.fn();
  private readonly pongListeners = new Set<(seq: number) => void>();
  private end: () => void = () => undefined;

  constructor() {
    this.exited = new Promise((resolve) => {
      this.end = () => resolve({ code: 1, signal: null });
    });
  }

  /** Exits without being asked to. */
  crash(): void {
    this.end();
  }

  onPong(listener: (seq: number) => void): () => void {
    this.pongListeners.add(listener);

    return () => {
      this.pongListeners.delete(listener);
    };
  }

  ping(seq: number): void {
    for (const listener of [...this.pongListeners]) {
      listener(seq);
    }
  }
}

/**
 * The loader's starter for a plugin whose effective execution mode is a
 * separate process (#197): it starts the process through the factory, under
 * the supervisor, and answers with what the app's process product for
 * the category builds over it. The process itself is a fake; its own specs
 * fork the real one. The supervisor is the real one, on Jest's clock.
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

  let pluginProcess: FakeProcess;
  let processes: { start: jest.Mock<Promise<PluginProcess>, [PluginProcessFactoryInput]> };
  let config: FakeRefreshes;
  let secrets: FakeRefreshes;
  let pluginActorScope: { run: jest.Mock };
  let adapter: jest.Mock<unknown, [ProcessSource]>;
  let loader: jest.Mocked<Pick<PluginLoaderService, 'quarantineRunning'>>;
  let moduleRef: { get: jest.Mock };

  const asProcess = (fake: FakeProcess): PluginProcess => fake as unknown as PluginProcess;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    pluginProcess = new FakeProcess();
    processes = { start: jest.fn().mockResolvedValue(pluginProcess) };
    config = new FakeRefreshes();
    secrets = new FakeRefreshes();
    pluginActorScope = {
      run: jest.fn((_pluginId: string, _unit: unknown, _reason: string, work: () => unknown) => work()),
    };
    adapter = jest.fn().mockReturnValue('what stands for the product');
    loader = { quarantineRunning: jest.fn().mockResolvedValue(undefined) };
    moduleRef = { get: jest.fn().mockReturnValue(loader) };
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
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
      new PluginProcessSupervisor(
        {
          markNotReady: jest.fn().mockResolvedValue(undefined),
          markReady: jest.fn().mockResolvedValue(undefined),
        } as unknown as PluginLoadRecorder,
        { run: <T>(_reason: string, work: () => T): T => work() } as unknown as SystemActorScope,
      ),
      config as unknown as PluginConfigService,
      secrets as unknown as PluginSecretSnapshotService,
      pluginActorScope as unknown as PluginActorScope,
      moduleRef as unknown as ModuleRef,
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
      signal: expect.any(AbortSignal),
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

      return asProcess(pluginProcess);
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

  describe('when the process crashes', () => {
    it('starts it again as it started the first, and what stands for the plugin finds the new one', async () => {
      const next = new FakeProcess();
      processes.start.mockResolvedValueOnce(asProcess(pluginProcess)).mockResolvedValueOnce(asProcess(next));
      await starterWith().start(input);
      const [source] = adapter.mock.calls[0];

      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(0);
      expect(() => source.current()).toThrow(PluginProcessExitedError);
      await jest.advanceTimersByTimeAsync(1_000);

      expect(processes.start).toHaveBeenCalledTimes(2);
      expect(processes.start.mock.calls[1][0]).toEqual({
        ...processes.start.mock.calls[0][0],
        runAsPlugin: expect.any(Function),
        signal: expect.any(AbortSignal),
      });
      expect(processes.start.mock.calls[1][0].signal).not.toBe(processes.start.mock.calls[0][0].signal);
      expect(source.current()).toBe(next);
      expect(source.generation()).toBe(2);
      // The plugin stays loaded: the server built what stands for it once.
      expect(adapter).toHaveBeenCalledTimes(1);
    });

    it('pushes each refresh to the process running the plugin now, and none to the one that crashed', async () => {
      const next = new FakeProcess();
      processes.start.mockResolvedValueOnce(asProcess(pluginProcess)).mockResolvedValueOnce(asProcess(next));
      await starterWith().start(input);
      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      config.fire('acme-games');

      expect(next.pushSnapshot).toHaveBeenCalledTimes(1);
      expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();
    });

    // The new process is sent the settings as they are when it starts, so a
    // refresh while it loads the plugin is one it has not seen.
    it('pushes a refresh heard while the new process loads the plugin, once it has', async () => {
      const next = new FakeProcess();
      processes.start.mockResolvedValueOnce(asProcess(pluginProcess)).mockImplementationOnce(async () => {
        secrets.fire('acme-games');

        return asProcess(next);
      });
      await starterWith().start(input);

      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(1_000);

      expect(next.pushSnapshot).toHaveBeenCalledTimes(1);
      expect(pluginProcess.pushSnapshot).not.toHaveBeenCalled();
    });

    // The loader starts plugins through this starter, so the starter can't
    // be built with the loader: it asks for it only when there is a plugin
    // to quarantine.
    it('has the loader quarantine a plugin whose process keeps crashing, and stops listening for refreshes', async () => {
      const [second, third] = [new FakeProcess(), new FakeProcess()];
      processes.start
        .mockResolvedValueOnce(asProcess(pluginProcess))
        .mockResolvedValueOnce(asProcess(second))
        .mockResolvedValueOnce(asProcess(third));
      const started = await starterWith().start(input);

      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);

      expect(moduleRef.get).not.toHaveBeenCalled();

      third.crash();
      await jest.advanceTimersByTimeAsync(0);

      expect(moduleRef.get).toHaveBeenCalledWith(PluginLoaderService);
      expect(loader.quarantineRunning).toHaveBeenCalledTimes(1);
      // Named by the dispose the loader registers it with, so the loader
      // quarantines this copy and no other the slug names (#197).
      expect(loader.quarantineRunning).toHaveBeenCalledWith(
        'acme-games',
        started.dispose,
        expect.any(PluginProcessCrashedError),
      );
      expect(loader.quarantineRunning.mock.calls[0][2]).toMatchObject({ slug: 'acme-games', crashes: 3 });
      expect(config.listeners.size).toBe(0);
      expect(secrets.listeners.size).toBe(0);
    });

    it('starts nothing more once the plugin is let go of', async () => {
      const started = await starterWith().start(input);
      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(0);

      await started.dispose();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(processes.start).toHaveBeenCalledTimes(1);
      expect(loader.quarantineRunning).not.toHaveBeenCalled();
    });
  });

  // The runtime's own providers, wired as its module wires them: the loader
  // is built with this starter, which is why the starter finds the loader
  // only when it has a plugin to quarantine.
  describe('in a Nest container', () => {
    const container = async () => {
      const testing = await Test.createTestingModule({
        providers: [
          { provide: SEPARATE_PROCESS_PLUGIN_STARTER, useClass: SeparateProcessPluginStarter },
          PluginProcessSupervisor,
          {
            provide: PluginLoaderService,
            inject: [SEPARATE_PROCESS_PLUGIN_STARTER],
            useFactory: (starter: PluginStarter) => ({ ...loader, builtWith: starter }),
          },
          { provide: PluginProcessFactory, useValue: processes },
          { provide: PluginConfigService, useValue: config },
          { provide: PluginSecretSnapshotService, useValue: secrets },
          { provide: PluginActorScope, useValue: pluginActorScope },
          {
            provide: PluginLoadRecorder,
            useValue: {
              markNotReady: jest.fn().mockResolvedValue(undefined),
              markReady: jest.fn().mockResolvedValue(undefined),
            },
          },
          { provide: SystemActorScope, useValue: { run: <T>(_reason: string, work: () => T): T => work() } },
          {
            provide: MODULE_OPTIONS_TOKEN,
            useValue: buildPluginModuleOptions({
              processRole: 'coordinator',
              processProducts: { [PluginCategory.DataGateway]: adapter },
              separateProcess: { childEntrypoint: '/opt/bge/plugin-child.cjs' },
            }),
          },
        ],
      }).compile();

      return { testing, starter: testing.get<PluginStarter>(SEPARATE_PROCESS_PLUGIN_STARTER) };
    };

    it('is built before the loader, and finds it once a plugin must be quarantined', async () => {
      const [second, third] = [new FakeProcess(), new FakeProcess()];
      processes.start
        .mockResolvedValueOnce(asProcess(pluginProcess))
        .mockResolvedValueOnce(asProcess(second))
        .mockResolvedValueOnce(asProcess(third));
      const { starter, testing } = await container();
      expect(testing.get<{ builtWith: unknown }>(PluginLoaderService).builtWith).toBe(starter);
      await starter.start(input);

      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(1_000);
      second.crash();
      await jest.advanceTimersByTimeAsync(5_000);
      third.crash();
      await jest.advanceTimersByTimeAsync(0);

      expect(loader.quarantineRunning).toHaveBeenCalledWith(
        'acme-games',
        expect.any(Function),
        expect.any(PluginProcessCrashedError),
      );
      await testing.close();
    });

    // Nest finds the supervisor's shutdown hook by its name.
    it('starts nothing once the container shuts down while a restart waits for its backoff', async () => {
      const { starter, testing } = await container();
      await starter.start(input);
      pluginProcess.crash();
      await jest.advanceTimersByTimeAsync(0);

      await testing.close();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(processes.start).toHaveBeenCalledTimes(1);
    });

    it('disposes of a running process when the container shuts down', async () => {
      const { starter, testing } = await container();
      await starter.start(input);

      await testing.close();

      expect(pluginProcess.dispose).toHaveBeenCalledTimes(1);
    });
  });
});
