import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { DatabaseService } from '@bge/database';
import { logFailure } from '@bge/logger';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PluginConfigEventsService } from '../config/plugin-config-events.service';
import {
  PLUGIN_CONFIG_REFRESH_INTERVAL_MS,
  PLUGIN_SECRET_REFRESH_INTERVAL_NAME,
} from '../config/plugin-config.constants';
import { declaredSecretsOf } from '../config/settings-part';
import { revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import { PluginSecretService } from './plugin-secret.service';
import { createUndecryptableSecretLog } from './undecryptable-secret-log';

const EMPTY_SECRETS: Readonly<Record<string, string>> = Object.freeze({});

/** What a snapshot is primed from: the plugin being loaded and the manifest it loads with. */
export interface PluginSecretSnapshotPrime {
  readonly manifest: PluginManifest;
  readonly pluginId: string;
  readonly slug: string;
}

/**
 * Holder of each loaded plugin's server secrets, as `PluginContext.secrets`
 * hands them over (#581). It mirrors `PluginConfigService`, the settings
 * snapshot, and lives beside it on purpose: secrets never sit in `config`, so
 * a plugin that logs its settings spills no credential.
 *
 * The loader primes a snapshot per loaded plugin before its factory runs. A
 * message on the settings reload channel refreshes it, and a server settings
 * write publishes one for a change to secrets alone too. A periodic backstop
 * re-reads every primed slug, to recover a message missed while Redis was
 * away.
 *
 * Secrets are decrypted only in the process that loads the plugin: a message
 * for a slug this process did not prime is ignored, though the api hears every
 * slug's, data-gateway plugins' included. Only the names the active
 * manifest's `config.server.secrets` declares are revealed; a secret an
 * activation stopped declaring is withheld.
 *
 * Readers get the current frozen record; a refresh swaps it whole, so a
 * reader sees the old record or the new, never a mix. A refresh that fails
 * keeps the record it had, for the next message or interval to retry. A row
 * that is gone or uninstalled drops the snapshot for good. Of two overlapping
 * refreshes, the one that started later wins when it succeeds, so a slow read
 * cannot put back a secret a rotation replaced; when it fails, the earlier
 * one's result stands.
 *
 * A secret that no longer decrypts is left out and logged once per name and
 * the time it was set, since every refresh reveals it again.
 *
 * A plugin in a separate process reads its secrets from a copy the server
 * sends it, so whoever owns that process hears of each refresh through
 * `onRefreshed` and sends the copy again (#197).
 */
@Injectable()
export class PluginSecretSnapshotService implements OnModuleInit {
  private readonly logger = new Logger(PluginSecretSnapshotService.name);
  private readonly logUndecryptable = createUndecryptableSecretLog((line) => this.logger.error(line));
  private readonly snapshots = new Map<string, Readonly<Record<string, string>>>();

  /**
   * The number of the last refresh that settled, per slug. A refresh settles
   * only when it started after that one, so an older slow read never
   * overwrites a newer one.
   */
  private readonly settled = new Map<string, number>();

  /**
   * The number of the prime that loaded each slug: no refresh numbered below
   * it may settle or evict. A refresh that started before an evict and a new
   * prime read the plugin the earlier load knew, so it must not drop the new
   * load's snapshot, nor fill it should the new prime fail.
   */
  private readonly primedAt = new Map<string, number>();

  /** Numbers each refresh in the order they start. */
  private refreshCount = 0;

  private readonly refreshListeners = new Set<(slug: string) => void>();

  constructor(
    private readonly db: DatabaseService,
    private readonly events: PluginConfigEventsService,
    private readonly secrets: PluginSecretService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe(async ({ slug }) => {
      await this.refresh(slug);
    });
  }

  /**
   * Loader seam: reveals the server secrets of a plugin being loaded, from
   * the manifest it loads with, and keeps them for its context. Awaited
   * before the plugin's factory runs, so a plugin reading a secret during
   * construction sees it.
   *
   * A failed read never fails the load: the plugin starts with no secrets,
   * as one whose secrets are unset would, the failure is logged, and the
   * snapshot is primed all the same, so the next message or interval fills
   * it. A quarantine would switch the plugin off over a passing database
   * error and leave a server admin to switch it on again.
   */
  async prime({ manifest, pluginId, slug }: PluginSecretSnapshotPrime): Promise<void> {
    const refresh = this.startRefresh();
    this.snapshots.set(slug, EMPTY_SECRETS);
    this.primedAt.set(slug, refresh);

    try {
      const values = await this.reveal(slug, pluginId, manifest);
      this.settle(slug, refresh, values);
    } catch (err) {
      this.logger.error(
        `Failed to read the server secrets of plugin '${slug}' as it loads, so it starts without them ` +
          `until the next reload: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Loader seam: drops a snapshot outright, when a load is quarantined after
   * priming. A plugin that never came up must not keep decrypted secrets or
   * ride the interval backstop. Unknown slugs are a no-op.
   */
  evict(slug: string): void {
    this.snapshots.delete(slug);
    this.settled.delete(slug);
    this.primedAt.delete(slug);
    // A reveal that names no undecryptable secret forgets the slug's, so an
    // evicted plugin leaves nothing behind in the log's memory.
    this.logUndecryptable(slug, SERVER_PLUGIN_UNIT, []);
  }

  /** The current secrets of `slug`; the frozen empty record when none are primed. */
  snapshotFor(slug: string): Readonly<Record<string, string>> {
    return this.snapshots.get(slug) ?? EMPTY_SECRETS;
  }

  /**
   * Hears of each refresh that swapped or dropped a loaded plugin's
   * snapshot, by the plugin's slug, once `snapshotFor` answers the new one
   * (#197). A refresh that failed, or lost to a later one, changed nothing
   * and tells nobody, and neither does the loader's own `prime` or `evict`.
   * The function it returns stops the listener hearing more. A listener
   * that throws is logged and breaks neither the refresh nor the other
   * listeners.
   */
  onRefreshed(listener: (slug: string) => void): () => void {
    this.refreshListeners.add(listener);

    return (): void => {
      this.refreshListeners.delete(listener);
    };
  }

  /** Re-reads one loaded plugin's server secrets and swaps its snapshot. A slug never primed is ignored. */
  async refresh(slug: string): Promise<void> {
    if (!this.snapshots.has(slug)) {
      return;
    }

    if (await this.reread(slug, this.startRefresh())) {
      this.tellRefreshed(slug);
    }
  }

  /**
   * Periodic backstop over every primed slug, on the settings snapshot's
   * cadence. Only fires in apps that register `ScheduleModule.forRoot()`;
   * `refresh()` swallows its own errors, so a tick can never crash the
   * scheduler.
   */
  @Interval(PLUGIN_SECRET_REFRESH_INTERVAL_NAME, PLUGIN_CONFIG_REFRESH_INTERVAL_MS)
  async refreshOnInterval(): Promise<void> {
    for (const slug of [...this.snapshots.keys()]) {
      await this.refresh(slug);
    }
  }

  /**
   * Reads `slug`'s secrets as refresh number `refresh`, and swaps them in,
   * or drops them, when that refresh is still the newest. Answers whether
   * the snapshot changed; a failed read keeps it and is logged.
   */
  private async reread(slug: string, refresh: number): Promise<boolean> {
    try {
      const row = await this.db.plugin.findUnique({
        where: { slug },
        select: { id: true, slug: true, version: true, manifestJson: true, uninstalledAt: true },
      });

      // Uninstall deletes the plugin's secrets and marks its row uninstalled (#320),
      // and its code can use no credential, so either end drops the snapshot.
      if (row === null || row.uninstalledAt !== null) {
        if (!this.isNewest(slug, refresh)) {
          return false;
        }

        this.evict(slug);
        this.logger.warn(`Plugin '${slug}' is ${row === null ? 'gone' : 'uninstalled'}: dropped its secrets`);

        return true;
      }

      // The row's manifest is the active one: an activation replaces it, and
      // what it declares is what a server admin manages and the plugin gets.
      const { manifest } = revalidateStoredManifest(
        row,
        this.options,
        (pluginSlug, detail) => new Error(`the stored manifest of plugin '${pluginSlug}': ${detail}`),
      );
      const values = await this.reveal(slug, row.id, manifest);

      return this.settle(slug, refresh, values);
    } catch (err) {
      this.logger.error(
        `Failed to refresh the server secrets of plugin '${slug}', keeping the ones it has: ${
          err instanceof Error ? err.message : err
        }`,
      );

      return false;
    }
  }

  /** Tells each listener of a refresh, outside the refresh's own error handling: a listener's failure is its own. */
  private tellRefreshed(slug: string): void {
    for (const listener of [...this.refreshListeners]) {
      try {
        listener(slug);
      } catch (err) {
        logFailure(this.logger, `A listener for the secrets refresh of plugin '${slug}' failed`, err);
      }
    }
  }

  /** The declared server secrets' values, after logging any that no longer decrypt. */
  private async reveal(
    slug: string,
    pluginId: string,
    manifest: PluginManifest,
  ): Promise<Readonly<Record<string, string>>> {
    const { values, undecryptable } = await this.secrets.reveal(this.db, {
      declared: declaredSecretsOf(manifest, 'server'),
      pluginId,
      unit: SERVER_PLUGIN_UNIT,
    });
    this.logUndecryptable(slug, SERVER_PLUGIN_UNIT, undecryptable);

    return values;
  }

  /** Numbers a refresh as it starts. */
  private startRefresh(): number {
    this.refreshCount += 1;

    return this.refreshCount;
  }

  /**
   * Whether a refresh may change `slug`'s snapshot: the slug is primed, the
   * refresh started no earlier than the prime that loaded it, and after the
   * last refresh of it that settled.
   */
  private isNewest(slug: string, refresh: number): boolean {
    const primedAt = this.primedAt.get(slug);

    return primedAt !== undefined && refresh >= primedAt && refresh > (this.settled.get(slug) ?? 0);
  }

  /**
   * Swaps in what a refresh read, unless the slug was evicted meanwhile, was
   * primed again after the refresh started, or a refresh that started later
   * has already settled. A refresh that failed never settles, so it cannot
   * throw away what an earlier one read. Answers whether it swapped.
   */
  private settle(slug: string, refresh: number, values: Readonly<Record<string, string>>): boolean {
    if (!this.snapshots.has(slug) || !this.isNewest(slug, refresh)) {
      return false;
    }

    this.snapshots.set(slug, values);
    this.settled.set(slug, refresh);

    return true;
  }
}
