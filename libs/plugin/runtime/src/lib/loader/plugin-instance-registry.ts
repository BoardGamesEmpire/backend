import { BasePluginRegistry } from '@boardgamesempire/plugin-contract';
import type { OnApplicationShutdown } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import type { LoadedPlugin } from './plugin-definition';

/**
 * The loader's slug-keyed registry of every successfully loaded plugin,
 * category-agnostic. Category registries (`DataGatewayRegistry` et al.,
 * #61/#194) adopt instances FROM here with their concrete typing; runtime
 * enable/disable flips both this registry and the category registry in the
 * mutating service (the service is authoritative — the lifecycle listener
 * only records provenance).
 *
 * Every way the server lets go of a plugin goes through `drop`, which calls
 * the plugin's `dispose` hook (#1686); `unregister` alone would leave it
 * un-disposed. Shutdown drops what is left, in the one place both execution
 * modes pass through (#197).
 */
@Injectable()
export class PluginInstanceRegistry extends BasePluginRegistry<LoadedPlugin> implements OnApplicationShutdown {
  protected override readonly registryName = 'plugin-instances';

  /** Drops whose `dispose` hook has not settled yet, by slug. */
  private readonly dropping = new Map<string, Promise<void>>();

  /**
   * Removes the plugin, then runs its `dispose` hook, which is bounded and
   * never rejects. A slug that isn't registered is a no-op, except that a
   * drop already running for it is awaited: removal comes first and is
   * synchronous, so a second drop finds no entry, and returns once the
   * first's hook has settled rather than before.
   */
  public async drop(slug: string): Promise<void> {
    const loaded = this.get(slug);

    if (loaded === undefined) {
      return this.dropping.get(slug);
    }

    this.unregister(slug);

    const pending = loaded.dispose().finally(() => {
      if (this.dropping.get(slug) === pending) {
        this.dropping.delete(slug);
      }
    });
    this.dropping.set(slug, pending);

    return pending;
  }

  /**
   * Drops what is left and waits for every drop in flight. This runs in
   * `onApplicationShutdown`, not `beforeApplicationShutdown`: the server still
   * serves until then (#673). Where this registry's module sits among its
   * siblings still matters: Nest runs one phase's hooks by module distance and
   * then in reverse import order, so a module imported earlier shuts down
   * AFTER a later one. A process whose drivers are built from these plugins
   * imports this registry's module before the drivers' (the coordinator's
   * `AppModule`, #1686), so the drivers are disposed first.
   */
  public async onApplicationShutdown(): Promise<void> {
    const drops = this.list().map((entry) => this.drop(entry.slug));

    await Promise.all([...drops, ...this.dropping.values()]);
  }
}
