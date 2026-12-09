import type { PluginActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { Logger } from '@nestjs/common';
import { pathToFileURL } from 'node:url';
import { disposePlugin } from './dispose-plugin';
import { pluginFactoryOf } from './plugin-factory-of';
import type { PluginStarter, PluginStartInput, StartedPlugin } from './plugin-starter';

/** Loads a plugin's entrypoint and answers its module namespace, keyed by export name. */
export type PluginModuleImport = (entrypointPath: string) => Promise<Record<string, unknown>>;

/**
 * Imports a plugin's entrypoint into this process: `import()` via a file URL
 * (Windows-safe; a bare absolute path is not a valid ESM specifier there).
 *
 * The `webpackIgnore` comment is what makes the import real in a built app.
 * The apps are webpack bundles, and webpack compiles an `import()` of an
 * expression into a lookup in a map of the modules it bundled. A plugin's
 * entrypoint is a path known only at boot, so that map is empty and every
 * lookup rejects with "Cannot find module", which the loader reads as a
 * plugin that failed to load. With the comment, webpack leaves the call as
 * Node's own `import()`, which reads the file from disk (#1083). The comment
 * has to stay inside the call's parentheses: webpack reads it from there.
 */
export async function importPluginModule(entrypointPath: string): Promise<Record<string, unknown>> {
  // A module namespace object is always an object keyed by export name, so
  // `import()`'s untyped result fits this annotation without a check.
  const namespace: Record<string, unknown> = await import(/* webpackIgnore: true */ pathToFileURL(entrypointPath).href);

  return namespace;
}

/**
 * Runs a plugin in this process (#197): imports its entrypoint, and invokes
 * its factory as the plugin's Server-wide self. Boot loads have no consent
 * unit to operate for, so the plugin acts as its Server-scope self until an
 * invocation enters a unit scope (#60). The product is the factory's own.
 *
 * The module import is a parameter so a spec can stand in for it. It is
 * {@link importPluginModule} unless one does.
 */
export class InProcessPluginStarter implements PluginStarter {
  private readonly logger = new Logger(InProcessPluginStarter.name);

  constructor(
    private readonly pluginActorScope: PluginActorScope,
    private readonly importModule: PluginModuleImport = importPluginModule,
  ) {}

  async start({ context, entrypoint, plugin }: PluginStartInput): Promise<StartedPlugin> {
    const factory = pluginFactoryOf(plugin.slug, await this.importModule(entrypoint));
    const asPlugin = <T>(reason: string, work: () => T): T =>
      this.pluginActorScope.run(plugin.id, SERVER_PLUGIN_UNIT, reason, work);

    const product = await asPlugin('plugin-boot-load', () => Promise.resolve(factory(context)));

    // The hook runs once, however many paths let go of the plugin (#1686).
    let disposal: Promise<void> | undefined;

    return {
      product,
      dispose: () => (disposal ??= disposePlugin({ slug: plugin.slug, product, asPlugin, logger: this.logger })),
    };
  }
}
