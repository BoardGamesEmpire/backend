import type { PluginCategory } from '@bge/database';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN, separateProcessMeansOf } from '../plugin-module.options';
import type { PluginProcessStartInput } from './plugin-process';
import { PluginProcess } from './plugin-process';

/** What a caller says of the plugin to start, by its category; the server's own values are the factory's to fill in. */
export type PluginProcessFactoryInput = Omit<
  PluginProcessStartInput,
  'childEntrypoint' | 'logger' | 'maxOldSpaceMb'
> & {
  readonly category: PluginCategory;
};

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

  /**
   * Forks the process and loads the plugin in it, as `PluginProcess.start`
   * does. A server that can't run the plugin's category apart, which its
   * boot normally refuses, rejects with the boot's own error and forks
   * nothing.
   */
  async start({ category, ...input }: PluginProcessFactoryInput): Promise<PluginProcess> {
    const { childEntrypoint } = separateProcessMeansOf(this.options, category);

    return PluginProcess.start({
      ...input,
      childEntrypoint,
      maxOldSpaceMb: this.config.getOrThrow<number>('plugins.processMaxOldSpaceMb'),
      logger: this.logger,
    });
  }
}
