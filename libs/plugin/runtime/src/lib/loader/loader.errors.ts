/**
 * Typed failures for the boot-time loader path (#59 Phase B). Every class
 * carries the plugin slug so the quarantine handler can persist a precise
 * `loadError` without string parsing. These are HOST errors — they never
 * cross into plugin code.
 */

import type { PluginCategory } from '@bge/database';

// Defined beside `pluginFactoryOf`, which the plugin's separate process
// bundles, so it can't import this file (#197).
export { PluginModuleShapeError } from './plugin-factory-of';

export class PluginDirectoryNotFoundError extends Error {
  override readonly name = 'PluginDirectoryNotFoundError';

  constructor(
    public readonly slug: string,
    public readonly expectedPath: string,
  ) {
    super(`Plugin '${slug}' directory not found at ${expectedPath}`);
  }
}

export class PluginDirectoryLayoutError extends Error {
  override readonly name = 'PluginDirectoryLayoutError';

  constructor(
    public readonly slug: string,
    reason: string,
  ) {
    super(`Plugin '${slug}' directory layout invalid: ${reason}`);
  }
}

export class PluginEntrypointError extends Error {
  override readonly name = 'PluginEntrypointError';

  constructor(
    public readonly slug: string,
    reason: string,
  ) {
    super(`Plugin '${slug}' entrypoint resolution failed: ${reason}`);
  }
}

/**
 * The plugin artifact directory a row's `installedSha256` names holds another
 * version than the row activated, or a manifest whose version can't be read
 * (#224). Every artifact has a directory of its own, so this is drift — the
 * row activated with the code never placed, or the directory edited by hand —
 * and never a staged update awaiting consent.
 */
export class PluginDiskVersionMismatchError extends Error {
  override readonly name = 'PluginDiskVersionMismatchError';

  constructor(
    public readonly slug: string,
    public readonly expectedVersion: string,
    public readonly foundVersion: string | null,
  ) {
    super(
      `Plugin '${slug}' artifact directory holds ${
        foundVersion === null ? 'a manifest with no readable version' : `v${foundVersion}`
      }, but its version on record is v${expectedVersion}`,
    );
  }
}

/**
 * The factory's product fails the check of the process hosting its category
 * (#1083): the server can't serve it as that category, so it is never
 * registered.
 */
export class PluginProductShapeError extends Error {
  override readonly name = 'PluginProductShapeError';

  constructor(
    public readonly slug: string,
    reason: string,
  ) {
    super(`Plugin '${slug}' product shape invalid: ${reason}`);
  }
}

/** A plugin attempted to emit an event it did not declare in `events.emits`. */
export class PluginEmitNotDeclaredError extends Error {
  override readonly name = 'PluginEmitNotDeclaredError';
  readonly code = 'PLUGIN_EMIT_NOT_DECLARED' as const;

  constructor(
    public readonly slug: string,
    public readonly eventName: string,
  ) {
    super(`Plugin '${slug}' attempted to emit undeclared event '${eventName}' — declare it in manifest events.emits`);
  }
}

/**
 * This process can't start a separate process for a category whose plugins
 * run in one (#197): its plugin module options name no process product for
 * the category, or no bundle for the process. A fault of how the app is
 * put together, not of any plugin, so the boot fails with it rather than
 * quarantining every plugin of the category. A plugin started in a separate
 * process anyway, by an override in a category this server no longer runs
 * apart, quarantines with it instead.
 */
export class PluginProcessProductMissingError extends Error {
  override readonly name = 'PluginProcessProductMissingError';

  constructor(
    public readonly category: PluginCategory,
    public readonly processRole: string,
  ) {
    super(
      `The ${processRole} process can't run ${category} plugins in a separate process: its plugin module ` +
        `options name no process product for ${category}, or no bundle for the process`,
    );
  }
}

/**
 * The plugins root's real path holds a `*` (#197). Node's permission model
 * reads one in `--allow-fs-read` as a wildcard, so a plugin's separate
 * process under that root could read more than its plugin's folder. Only
 * the operator's `PLUGINS_ROOT` can put one there, never a plugin, so the
 * boot of a process that runs plugins apart fails with it rather than
 * quarantining every plugin of the category at its first start.
 */
export class PluginsRootWildcardError extends Error {
  override readonly name = 'PluginsRootWildcardError';
  readonly code = 'PLUGINS_ROOT_WILDCARD' as const;

  constructor(public readonly pluginsRoot: string) {
    super(
      `The plugins root '${pluginsRoot}' holds a '*', which Node's permission model would read as a wildcard ` +
        "for a plugin's separate process: set PLUGINS_ROOT to a path without one",
    );
  }
}
