import { PluginCategory } from '@bge/database';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PluginProcessProductMissingError } from '../loader/loader.errors';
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
    processProducts: { [PluginCategory.DataGateway]: jest.fn() },
    separateProcess: { childEntrypoint: '/opt/bge/plugin-child.cjs' },
  };

  /** What the factory hands `PluginProcess.start` of its input: all but the category. */
  const startInput: Omit<PluginProcessFactoryInput, 'category'> = {
    slug: 'acme.demo-sink',
    pluginId: 'plg_demo_sink',
    rootDir: '/var/lib/bge/plugins/acme.demo-sink/0f3a',
    entrypoint: '/var/lib/bge/plugins/acme.demo-sink/0f3a/dist/index.js',
    emits: ['plugin.acme.demo-sink.digest-sent'],
    serverContext: {} as PluginContext,
    runAsPlugin: (_reason, work) => work(),
    signal: new AbortController().signal,
  };

  const input: PluginProcessFactoryInput = { ...startInput, category: PluginCategory.DataGateway };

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
      ...startInput,
      childEntrypoint: '/opt/bge/plugin-child.cjs',
      maxOldSpaceMb: 384,
      logger: expect.any(Logger),
    });
  });

  // A server built without the bundle, or without the category's process
  // product, can't run a plugin apart. It says so with the error its boot
  // check fails with, rather than fork a path that isn't there.
  it.each<[string, PluginModuleOptions]>([
    ['no bundle', { ...options, separateProcess: undefined }],
    ['no process product for the category', { ...options, processProducts: {} }],
  ])('rejects, and forks nothing, on a server that names %s (#197)', async (_what, moduleOptions) => {
    await expect(factoryWith(moduleOptions).start(input)).rejects.toThrow(
      new PluginProcessProductMissingError(PluginCategory.DataGateway, 'coordinator'),
    );
    expect(start).not.toHaveBeenCalled();
  });
});
