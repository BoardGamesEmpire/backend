import type { PluginActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { InProcessPluginStarter } from './in-process.starter';
import { PluginModuleShapeError } from './loader.errors';
import type { PluginStartInput } from './plugin-starter';

/**
 * The loader's starter for a plugin that runs in this process (#197): it
 * imports the entrypoint and invokes the factory as the plugin, and lets go
 * of the product through its `dispose` hook (#1686).
 */
describe('InProcessPluginStarter (#197)', () => {
  const context = { slug: 'acme.demo-sink' } as PluginContext;
  const input: PluginStartInput = {
    plugin: { id: 'plugin-1', slug: 'acme.demo-sink' } as Plugin,
    manifest: {} as PluginManifest,
    context,
    rootDir: '/var/lib/bge/plugins/acme.demo-sink/0f3a',
    entrypoint: '/var/lib/bge/plugins/acme.demo-sink/0f3a/dist/index.js',
  };

  let pluginActorScope: { run: jest.Mock };
  let importModule: jest.Mock<Promise<Record<string, unknown>>, [string]>;

  beforeEach(() => {
    pluginActorScope = {
      run: jest.fn((_pluginId: string, _unit: unknown, _reason: string, work: () => unknown) => work()),
    };
    importModule = jest.fn();
  });

  const starter = (): InProcessPluginStarter =>
    new InProcessPluginStarter(pluginActorScope as unknown as PluginActorScope, importModule);

  it("imports the entrypoint and answers the factory's product, invoked with the context as the plugin", async () => {
    const product = { sink: true };
    const factory = jest.fn().mockResolvedValue(product);
    importModule.mockResolvedValue({ default: factory });

    const started = await starter().start(input);

    expect(importModule).toHaveBeenCalledWith(input.entrypoint);
    expect(factory).toHaveBeenCalledWith(context);
    expect(started.product).toBe(product);
    expect(pluginActorScope.run).toHaveBeenCalledWith(
      'plugin-1',
      SERVER_PLUGIN_UNIT,
      'plugin-boot-load',
      expect.any(Function),
    );
  });

  it('refuses a module with no factory, invoking nothing', async () => {
    importModule.mockResolvedValue({ notAFactory: true });

    await expect(starter().start(input)).rejects.toThrow(PluginModuleShapeError);
    expect(pluginActorScope.run).not.toHaveBeenCalled();
  });

  it("its dispose runs the product's hook once, as the plugin (#1686)", async () => {
    const dispose = jest.fn();
    importModule.mockResolvedValue({ default: () => ({ dispose }) });
    const started = await starter().start(input);

    const first = started.dispose();
    const second = started.dispose();
    await first;

    expect(second).toBe(first);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(pluginActorScope.run).toHaveBeenLastCalledWith(
      'plugin-1',
      SERVER_PLUGIN_UNIT,
      'plugin-dispose',
      expect.any(Function),
    );
  });

  it('its dispose never rejects, whatever the hook throws (#1686)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    importModule.mockResolvedValue({
      default: () => ({
        dispose: () => {
          throw new Error('hook exploded');
        },
      }),
    });
    const started = await starter().start(input);

    await expect(started.dispose()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('hook exploded'));
    warn.mockRestore();
  });
});
