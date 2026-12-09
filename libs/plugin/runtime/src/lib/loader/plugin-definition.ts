import type { PluginCategory, PluginScope } from '@bge/database';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';

/**
 * A successfully loaded plugin as held by `PluginInstanceRegistry`:
 * the factory's product plus the identity needed for category adoption
 * and diagnostics (#79).
 *
 * Host-internal on purpose — the snapshot carries Prisma enums, which the
 * publishable contract lib (`@boardgamesempire/plugin-contract`, home of the
 * author-facing `PluginFactory` this used to sit beside) must not reference.
 */
export interface LoadedPlugin {
  readonly category: PluginCategory;

  /**
   * Runs the product's `dispose` hook as the plugin, under a bound (#1686).
   * It never rejects, and a second call returns the first call's promise, so
   * every path that drops the plugin may call it. Reach it through
   * `PluginInstanceRegistry.drop`, which also removes the entry.
   */
  readonly dispose: () => Promise<void>;

  /** The plugin row's `installedAt` as the loader read it: which install this is (#1083). */
  readonly installedAt: Date;

  readonly instance: unknown;
  readonly manifest: PluginManifest;
  readonly pluginId: string;
  readonly scope: PluginScope;

  /** The artifact the plugin was loaded from, as the directory it ran from names it (#1094). */
  readonly sha256: PluginArtifactSha256;

  readonly slug: string;
}
