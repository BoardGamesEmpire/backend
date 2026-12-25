import { DatabaseService } from '@bge/database';
import { logFailure } from '@bge/logger';
import { isPlainJsonObject } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { isDeepStrictEqual } from 'node:util';
import { Listeners } from '../util/listeners';
import { deepFreeze } from './deep-freeze';
import { PluginConfigEventsService } from './plugin-config-events.service';
import { PLUGIN_CONFIG_REFRESH_INTERVAL_MS, PLUGIN_CONFIG_REFRESH_INTERVAL_NAME } from './plugin-config.constants';

const EMPTY_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * Holder of per-plugin SERVER-scope config snapshots consumed through
 * `PluginContext.config`. The loader primes a snapshot per loaded plugin;
 * Redis pub/sub refreshes the affected slug on every committed config
 * change; a periodic backstop re-reads all known slugs to recover from a
 * message missed during a transient Redis disconnect.
 *
 * Concurrency model mirrors `SafeHttpPolicyService`: readers get the
 * current frozen snapshot reference; `refresh()` swaps the reference
 * atomically, so a reader mid-request sees the old snapshot or the new,
 * never a partial. Refresh failures retain the prior snapshot (the next
 * event or interval retries); a row that is gone OR tombstoned drops the
 * snapshot — the plugin was uninstalled and serving stale config would mask
 * that loudly-relevant fact.
 *
 * A plugin in a separate process reads its settings from a copy the server
 * sends it, so whoever owns that process hears of each refresh through
 * `onRefreshed` and sends the copy again (#197).
 */
@Injectable()
export class PluginConfigService implements OnModuleInit {
  private readonly logger = new Logger(PluginConfigService.name);

  private readonly refreshListeners = new Listeners<string>(
    this.logger,
    (slug) => `A listener for the config refresh of plugin '${slug}' failed`,
  );

  private readonly snapshots = new Map<string, Readonly<Record<string, unknown>>>();

  /** Numbers each refresh in the order they start. */
  private refreshCount = 0;

  /**
   * The number of the last refresh that settled, per slug. A refresh settles
   * only when it started after that one, so an older slow read never brings
   * back settings a newer one replaced, nor a host they no longer name
   * (#1293). One that failed never settles.
   */
  private readonly settled = new Map<string, number>();

  constructor(
    private readonly db: DatabaseService,
    private readonly events: PluginConfigEventsService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe(async ({ slug }) => {
      await this.refresh(slug);
    });
  }

  /** Loader seam: installs the boot-time snapshot for a freshly loaded plugin. */
  prime(slug: string, config: unknown): void {
    this.snapshots.set(slug, this.normalize(slug, config));
  }

  /**
   * Loader seam: drops a snapshot outright. Used when a load is quarantined
   * after priming — a plugin that never came up must not keep serving config
   * or occupy a slot in the interval backstop. Unknown slugs are a no-op.
   */
  evict(slug: string): void {
    this.snapshots.delete(slug);
  }

  /**
   * Current snapshot for `slug`; the frozen empty object when nothing is
   * primed (a plugin reading config before/without any stored value gets a
   * stable, safe default rather than `undefined` branches).
   */
  snapshotFor(slug: string): Readonly<Record<string, unknown>> {
    return this.snapshots.get(slug) ?? EMPTY_CONFIG;
  }

  /**
   * Hears of each refresh that changed or dropped a plugin's snapshot, by
   * the plugin's slug, once `snapshotFor` answers the new one (#197). A
   * refresh that failed, or read what the snapshot already held, changed
   * nothing and tells nobody, and neither does the loader's own `prime` or
   * `evict`. The function it returns stops the
   * listener hearing more. A listener that throws is logged and breaks
   * neither the refresh nor the other listeners.
   */
  onRefreshed(listener: (slug: string) => void): () => void {
    return this.refreshListeners.add(listener);
  }

  /** Re-reads one plugin's config from DB and swaps its snapshot. */
  async refresh(slug: string): Promise<void> {
    if (await this.reread(slug)) {
      // Outside the refresh's own error handling: a listener's failure is its own.
      this.refreshListeners.tell(slug);
    }
  }

  /**
   * Periodic backstop over every known slug. Only fires in apps that
   * register `ScheduleModule.forRoot()`; `refresh()` swallows its own
   * errors, so a tick can never crash the scheduler.
   */
  @Interval(PLUGIN_CONFIG_REFRESH_INTERVAL_NAME, PLUGIN_CONFIG_REFRESH_INTERVAL_MS)
  async refreshOnInterval(): Promise<void> {
    for (const slug of this.snapshots.keys()) {
      await this.refresh(slug);
    }
  }

  /**
   * Swaps or drops `slug`'s snapshot from its row, and answers whether that
   * changed it; a failed read keeps it and is logged, and one that a later
   * refresh has overtaken changes nothing. Every interval re-reads each
   * plugin's row, and most find it as it was.
   */
  private async reread(slug: string): Promise<boolean> {
    this.refreshCount += 1;
    const refresh = this.refreshCount;

    try {
      const row = await this.db.plugin.findUnique({ where: { slug }, select: { config: true, uninstalledAt: true } });

      if (refresh < (this.settled.get(slug) ?? 0)) {
        return false;
      }

      this.settled.set(slug, refresh);

      if (row === null) {
        const dropped = this.snapshots.delete(slug);
        this.logger.warn(`Plugin '${slug}' no longer exists — dropped its config snapshot`);
        return dropped;
      }

      // Uninstall TOMBSTONES rather than deletes (#320), so an absent row is
      // no longer the only end-of-life signal: the config column survives
      // precisely so a reinstall can inherit it, and serving it meanwhile
      // would keep a removed plugin's settings live in this process.
      if (row.uninstalledAt !== null) {
        const dropped = this.snapshots.delete(slug);
        this.logger.warn(`Plugin '${slug}' is uninstalled — dropped its config snapshot`);
        return dropped;
      }

      const previous = this.snapshots.get(slug);
      const next = this.normalize(slug, row.config);
      this.snapshots.set(slug, next);
      this.logger.debug(`Config snapshot refreshed for plugin '${slug}'`);

      return previous === undefined || !isDeepStrictEqual(previous, next);
    } catch (err) {
      logFailure(this.logger, `Failed to refresh config for plugin '${slug}' — retaining existing snapshot`, err);

      return false;
    }
  }

  /**
   * `Plugin.config` is a Json column governed by the schema of the
   * manifest's `config.server` part (#581) — an object in every legitimate
   * state. A non-object
   * (hand-edited row, migration anomaly) is normalized to the empty
   * snapshot with a loud log rather than handing plugins a scalar where
   * they expect a record.
   */
  private normalize(slug: string, config: unknown): Readonly<Record<string, unknown>> {
    if (!isPlainJsonObject(config)) {
      this.logger.error(
        `Plugin '${slug}' config is not an object (got ${describeType(config)}) — serving empty config`,
      );
      return EMPTY_CONFIG;
    }

    try {
      // Deep clone: the value arrives as a Prisma Json tree whose nested
      // objects would otherwise be shared with the caller's row object, so a
      // shallow spread leaves nested state reachable and mutable.
      const cloned = structuredClone(config);

      return deepFreeze(cloned);
    } catch (err) {
      this.logger.error(
        `Plugin '${slug}' config could not be cloned — serving empty config: ${
          err instanceof Error ? err.message : err
        }`,
      );

      return EMPTY_CONFIG;
    }
  }
}

/**
 * Operator-facing type label. `typeof` collapses `null` and arrays into
 * 'object', which is exactly the diagnosis an operator staring at a bad
 * `Plugin.config` row needs distinguished.
 */
function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return 'array';
  }

  return typeof value;
}
