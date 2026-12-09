import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import type { PluginProcessStartInput } from './plugin-process';
import { PluginProcess } from './plugin-process';

/** What a caller says of the plugin to start; the server's own values are the factory's to fill in. */
export type PluginProcessFactoryInput = Omit<PluginProcessStartInput, 'childEntrypoint' | 'logger' | 'maxOldSpaceMb'>;

/**
 * Starts a plugin's separate process (#197) with what this server brings to
 * every one: the bundle the process runs, which the app names in the
 * module's options, and the heap cap the operator set
 * (`PLUGIN_PROCESS_MAX_OLD_SPACE_MB`).
 */
@Injectable()
export class PluginProcessFactory {
  private readonly logger = new Logger(PluginProcess.name);

  constructor(
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
    private readonly config: ConfigService,
  ) {}

  /** Forks the process and loads the plugin in it, as `PluginProcess.start` does. */
  async start(input: PluginProcessFactoryInput): Promise<PluginProcess> {
    const childEntrypoint = this.options.separateProcess?.childEntrypoint;
    if (childEntrypoint === undefined) {
      throw new Error(`This server can't run plugin '${input.slug}' in a separate process: it names no bundle for one`);
    }

    return PluginProcess.start({
      ...input,
      childEntrypoint,
      maxOldSpaceMb: this.config.getOrThrow<number>('plugins.processMaxOldSpaceMb'),
      logger: this.logger,
    });
  }
}
