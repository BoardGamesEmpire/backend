import { PluginActorScope, SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { Inject, Injectable } from '@nestjs/common';
import { PluginConfigService } from '../config/plugin-config.service';
import { PluginProcessProductMissingError } from '../loader/loader.errors';
import type { PluginStarter, PluginStartInput, StartedPlugin } from '../loader/plugin-starter';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import type { PluginProcess } from './plugin-process';
import { PluginProcessFactory } from './plugin-process.factory';
import { singleProcessSource, SnapshotRefreshRelay } from './process-source';

/**
 * Runs a plugin in a separate process (#197): starts the process, which
 * loads the plugin there, and answers with what the host app's
 * `processProducts` builds for the plugin's category to stand for it here.
 * Letting go of the plugin disposes the process, which runs the plugin's own
 * `dispose` hooks before it exits (#1686).
 *
 * The plugin's settings and secrets go to the process in the frame that
 * loads it, and every refresh of either after that is pushed to it, so
 * `config.current()` and `secrets.current()` there stay as fresh as they are
 * in-process. The refreshes are listened to from before the process starts.
 */
@Injectable()
export class SeparateProcessPluginStarter implements PluginStarter {
  constructor(
    private readonly processes: PluginProcessFactory,
    private readonly configService: PluginConfigService,
    private readonly secretSnapshots: PluginSecretSnapshotService,
    private readonly pluginActorScope: PluginActorScope,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  async start({ context, entrypoint, manifest, plugin, rootDir }: PluginStartInput): Promise<StartedPlugin> {
    const adapter = this.options.processProducts?.[plugin.category];

    // The boot refuses a process that loads such a category without one, so
    // only an override to a separate process in a category that no longer
    // runs apart gets here: that plugin quarantines, and no process starts.
    if (adapter === undefined) {
      throw new PluginProcessProductMissingError(plugin.category, this.options.processRole);
    }

    const refreshes = new SnapshotRefreshRelay(plugin.slug, [this.configService, this.secretSnapshots]);
    let pluginProcess: PluginProcess;

    try {
      pluginProcess = await this.processes.start({
        slug: plugin.slug,
        pluginId: plugin.id,
        rootDir,
        entrypoint,
        emits: manifest.events.emits,
        hostContext: context,
        // What the process does for the plugin outside every call, it does as
        // the plugin's Server-wide self, as the in-process load does (#60).
        runAsPlugin: (reason, work) => this.pluginActorScope.run(plugin.id, SERVER_PLUGIN_UNIT, reason, work),
      });
    } catch (err) {
      refreshes.stop();

      throw err;
    }

    const source = singleProcessSource({ pluginProcess, refreshes, slug: plugin.slug });

    try {
      return { product: adapter(source), dispose: () => source.dispose() };
    } catch (err) {
      await source.dispose();

      throw err;
    }
  }
}
