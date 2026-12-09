import type { PluginContext } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PluginModuleOptions } from '../plugin-module.options';
import { PluginProcess } from './plugin-process';
import type { PluginProcessFactoryInput } from './plugin-process.factory';
import { PluginProcessFactory } from './plugin-process.factory';

describe('PluginProcessFactory (#197)', () => {
  const options: PluginModuleOptions = {
    bgeVersion: '0.1.0',
    defaultLocale: 'en',
    loadCategories: [],
    pluginsRoot: '/var/lib/bge/plugins',
    processRole: 'coordinator',
    separateProcess: { childEntrypoint: '/opt/bge/plugin-child.cjs' },
  };

  const input: PluginProcessFactoryInput = {
    slug: 'demo-sink',
    pluginId: 'plg_demo_sink',
    rootDir: '/var/lib/bge/plugins/demo-sink/0f3a',
    entrypoint: '/var/lib/bge/plugins/demo-sink/0f3a/dist/index.js',
    emits: ['plugin.demo-sink.digest-sent'],
    hostContext: {} as PluginContext,
    runAsPlugin: (_reason, work) => work(),
    signal: new AbortController().signal,
  };

  const started = {} as PluginProcess;
  let config: { getOrThrow: jest.Mock };
  let start: jest.SpyInstance;

  beforeEach(() => {
    config = { getOrThrow: jest.fn().mockReturnValue(384) };
    start = jest.spyOn(PluginProcess, 'start').mockResolvedValue(started);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const factoryWith = (moduleOptions: PluginModuleOptions): PluginProcessFactory =>
    new PluginProcessFactory(moduleOptions, config as unknown as ConfigService);

  it("starts the process with the bundle this server names and the operator's memory cap", async () => {
    const process = await factoryWith(options).start(input);

    expect(process).toBe(started);
    expect(config.getOrThrow).toHaveBeenCalledWith('plugins.processMaxOldSpaceMb');
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith({
      ...input,
      childEntrypoint: '/opt/bge/plugin-child.cjs',
      maxOldSpaceMb: 384,
      logger: expect.any(Logger),
    });
  });

  // A server built without the bundle can't run a plugin apart; it says so
  // rather than fork a path that isn't there.
  it('rejects, and forks nothing, on a server that names no bundle', async () => {
    const withoutBundle: PluginModuleOptions = { ...options, separateProcess: undefined };

    await expect(factoryWith(withoutBundle).start(input)).rejects.toThrow(
      "This server can't run plugin 'demo-sink' in a separate process: it names no bundle for one",
    );
    expect(start).not.toHaveBeenCalled();
  });
});
