import { PluginActorScope } from '@bge/actor-context';
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PluginConfigService } from '../config/plugin-config.service';
import { PluginLoaderService } from '../loader/plugin-loader.service';
import type { PluginStarter, PluginStartInput, StartedPlugin } from '../loader/plugin-starter';
import { runAsServerPlugin } from '../loader/run-as-plugin';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN, separateProcessMeansOf } from '../plugin-module.options';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import type { PluginProcess } from './plugin-process';
import { PluginProcessFactory } from './plugin-process.factory';
import { PluginProcessSupervisor } from './plugin-process.supervisor';
import type { ProcessSource } from './process-source';
import { SnapshotRefreshRelay } from './process-source';

/**
 * Runs a plugin in a separate process (#197): starts the process, which
 * loads the plugin there, and answers with what the app's
 * `processProducts` builds for the plugin's category to stand for it here.
 * Letting go of the plugin disposes the process, which runs the plugin's own
 * `dispose` hooks before it exits (#1686).
 *
 * The process runs under the supervisor: one that crashes or stops answering
 * is started again, the same way as the first, and what stands for the
 * plugin finds the new one through its source. A plugin whose process keeps
 * crashing is quarantined by the loader.
 *
 * The plugin's settings and secrets go to the process in the frame that
 * loads it, and every refresh of either after that is pushed to it, so
 * `config.current()` and `secrets.current()` there stay as fresh as they are
 * in-process. The refreshes are listened to from before the process starts,
 * and held again while each later process loads the plugin.
 */
@Injectable()
export class SeparateProcessPluginStarter implements PluginStarter {
  constructor(
    private readonly processes: PluginProcessFactory,
    private readonly supervisor: PluginProcessSupervisor,
    private readonly configService: PluginConfigService,
    private readonly secretSnapshots: PluginSecretSnapshotService,
    private readonly pluginActorScope: PluginActorScope,
    private readonly moduleRef: ModuleRef,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  async start({ context, entrypoint, manifest, plugin, rootDir }: PluginStartInput): Promise<StartedPlugin> {
    // The boot refuses a process that loads such a category without what it
    // takes, so only an override to a separate process in a category that no
    // longer runs apart throws here: that plugin quarantines, and no process
    // starts.
    const { processProduct: adapter } = separateProcessMeansOf(this.options, plugin.category);

    const refreshes = new SnapshotRefreshRelay(plugin.slug, [this.configService, this.secretSnapshots]);

    // The first process and each one after a crash start the same way.
    const startProcess = async (signal: AbortSignal): Promise<PluginProcess> => {
      // A refresh from here on is one the new process may not have been sent.
      refreshes.hold();

      const pluginProcess = await this.processes.start({
        category: plugin.category,
        slug: plugin.slug,
        pluginId: plugin.id,
        rootDir,
        entrypoint,
        emits: manifest.events.emits,
        serverContext: context,
        // What the process does for the plugin outside every call, it does as
        // the plugin's Server-wide self, as the in-process load does (#60).
        runAsPlugin: runAsServerPlugin(this.pluginActorScope, plugin.id),
        signal,
      });

      refreshes.forwardTo(() => pluginProcess.pushSnapshot());

      return pluginProcess;
    };

    let source: ProcessSource | null = null;

    // Made before the supervisor starts, so its give-up can name this copy by
    // it: the loader registers the copy with this same function (#197).
    const dispose = async (): Promise<void> => {
      refreshes.stop();

      await source?.dispose();
    };

    try {
      source = await this.supervisor.supervise(plugin.slug, startProcess, {
        onGiveUp: (err) => {
          refreshes.stop();

          // Resolved only now. The loader is built with this starter, so the
          // starter can't be built with the loader.
          return this.moduleRef.get(PluginLoaderService).quarantineRunning(plugin.slug, dispose, err);
        },
      });
    } catch (err) {
      refreshes.stop();

      throw err;
    }

    try {
      return { dispose, product: adapter(source) };
    } catch (err) {
      await dispose();

      throw err;
    }
  }
}
