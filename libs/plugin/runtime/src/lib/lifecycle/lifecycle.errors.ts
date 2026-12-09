import type { ManifestIssue, PluginCategoryValue } from '@boardgamesempire/plugin-manifest';
import type { PluginChangeKind } from '../manifest/manifest-move';
import { describeManifestMove } from '../manifest/manifest-move';

/**
 * Typed failures for the server lifecycle surface (#320): enable, disable,
 * server config write, the execution mode override (#197), uninstall. Domain
 * errors, not HTTP exceptions — the API filter owns the status mapping, the
 * same discipline as the install, update, and consent act errors.
 */

/** The actor is not a server admin. Lifecycle control is a server-admin act, exactly as install and update consent are. */
export class PluginLifecycleAuthorityError extends Error {
  override readonly name = 'PluginLifecycleAuthorityError';

  constructor(public readonly actorId: string) {
    super(
      `Actor '${actorId}' lacks authority: enabling, disabling, configuring, or uninstalling a plugin requires a server admin`,
    );
  }
}

/** No `Plugin` row exists for the slug. */
export class PluginLifecycleNotFoundError extends Error {
  override readonly name = 'PluginLifecycleNotFoundError';

  constructor(public readonly slug: string) {
    super(`Plugin '${slug}' is not installed`);
  }
}

/**
 * The row exists but is a tombstone (`uninstalledAt` set): its code is gone
 * and its consent surface was purged. Uninstall force-disabled it already,
 * so there is nothing to enable, disable, configure, or uninstall again —
 * reinstalling the slug clears the tombstone; that path is the installer's.
 */
export class PluginLifecycleTombstonedError extends Error {
  override readonly name = 'PluginLifecycleTombstonedError';

  constructor(
    public readonly slug: string,
    public readonly uninstalledAt: Date,
  ) {
    super(`Plugin '${slug}' was uninstalled at ${uninstalledAt.toISOString()} — reinstall it to manage it again`);
  }
}

/**
 * The active plugin manifest was replaced, or the plugin reinstalled, between
 * the config write's read and its locked transaction, so the document it
 * validated was judged against a plugin manifest that is no longer the stored
 * one (#578). `kind` names which writer moved it; the version pair makes the
 * retry informed, though it alone cannot say whether consent survived.
 * Retryable, and immediately: the writer that moved it has already committed.
 *
 * The slug is `pluginSlug`, as on `PluginUnitPluginChangedError`, so one
 * renderer serves every plugin manifest move refusal.
 */
export class PluginLifecyclePluginChangedError extends Error {
  override readonly name = 'PluginLifecyclePluginChangedError';

  constructor(
    public readonly pluginSlug: string,
    public readonly kind: PluginChangeKind,
    public readonly expectedVersion: string,
    public readonly actualVersion: string,
  ) {
    super(describeManifestMove(pluginSlug, kind, expectedVersion, actualVersion));
  }
}

/** The stored active manifest failed re-validation on the config write path — corrupted server state, never a caller error. */
export class PluginLifecycleManifestError extends Error {
  override readonly name = 'PluginLifecycleManifestError';

  constructor(
    public readonly pluginSlug: string,
    detail: string,
    public readonly issues?: readonly ManifestIssue[],
  ) {
    super(`Stored manifest for plugin '${pluginSlug}' is invalid: ${detail}`);
  }
}

/**
 * A server admin chose to run the plugin in a separate process, and plugins
 * of its category can't run that way yet (#197). Nothing is written. Running
 * it in-process, or clearing the choice, is always accepted. `category` is in
 * the manifest's vocabulary.
 */
export class PluginExecutionModeUnsupportedError extends Error {
  override readonly name = 'PluginExecutionModeUnsupportedError';

  constructor(
    public readonly slug: string,
    public readonly category: PluginCategoryValue,
  ) {
    super(
      `Plugin '${slug}' can't run in a separate process: plugins of the '${category}' category can't run that way yet`,
    );
  }
}
