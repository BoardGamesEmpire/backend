import type { PluginUnit } from '@bge/actor-context';
import type { Plugin, PluginUnitCoordinates } from '@bge/database';
import { DatabaseService, hasLivePluginLoad, Prisma, roleLoading } from '@bge/database';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginConfigValidationError, PluginSettingsPartMissingError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginSettingsRead } from '../config/plugin-settings-read';
import { settingsDocumentOf } from '../config/plugin-settings-read';
import { isSameConfigDocument } from '../config/same-config-document';
import { writableSettingsSchemaTargetOf } from '../config/settings-part';
import { PluginUnitSwitchedOffEvent, PluginUnitSwitchedOnEvent } from '../events/consent-unit.events';
import { PluginConfigUpdatedEvent, PluginUninstalledEvent } from '../events/plugin.events';
import { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import { disablePluginDataGatewayRow } from '../install/plugin-data-gateway-row';
import { PluginInstanceRegistry } from '../loader/plugin-instance-registry';
import type { ClaimedPluginRow } from '../manifest/manifest-move';
import { bindManifest, classifyManifestMove } from '../manifest/manifest-move';
import { revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import type { PluginSecretStatus } from '../secrets/plugin-secret.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { secretStatusAfterCommit, secretTimestampsOf, sentSecretChanges } from '../secrets/sent-secrets';
import { CLEARED_STAGED_UPDATE } from '../update/staged-update.columns';
import {
  PluginLifecycleAuthorityError,
  PluginLifecycleManifestError,
  PluginLifecycleNotFoundError,
  PluginLifecyclePluginChangedError,
  PluginLifecycleTombstonedError,
} from './lifecycle.errors';

export interface PluginLifecycleActionInput {
  /**
   *  The acting admin — resolved from CLS at the API edge, verified here, never taken from a request body.
   */
  readonly actorId: string;

  readonly slug: string;
}

/**
 * A server settings write (#581): the document, the plugin secrets, or both.
 * A write sends at least one; the API's body validation refuses one with
 * neither.
 */
export interface PluginConfigWriteInput extends PluginLifecycleActionInput {
  /** The whole document, replacing the one stored; left out, the document is unchanged. */
  readonly config?: Record<string, unknown>;

  /** By name: a string sets the secret, `null` clears it, and a name left out is unchanged. Validated here. */
  readonly secrets?: Readonly<Record<string, unknown>>;
}

/** The server's settings after a write: the plugin row, and each declared server secret's status, never a value. */
export interface PluginConfigWriteResult {
  readonly plugin: Plugin;
  readonly secrets: readonly PluginSecretStatus[];
}

/** The Server unit, whose plugin secrets the server settings write reads and writes (#581). */
const SERVER_UNIT: PluginUnitCoordinates = { scopeType: 'Server' };

export interface PluginUninstallInput extends PluginLifecycleActionInput {
  /**
   * Also reset the server's settings and delete retained household/user
   * config rows; default false — the tombstone exists to preserve them for a
   * reinstall. Plugin secrets are deleted either way (#581).
   */
  readonly purgeData?: boolean;
}

export interface PluginUninstallResult {
  /** Household/user units that had the plugin enabled at uninstall time — the announcement seam (#324). */
  readonly affectedUnits: readonly PluginUnit[];

  readonly plugin: Plugin;
}

/**
 * Server-level plugin lifecycle (#320): the admin's enable/disable switch,
 * the server config write, and uninstall — the first writer of
 * `uninstalledAt`.
 *
 * Two consumers of every state flip, in order: the in-process
 * `PluginInstanceRegistry` (the DB write alone does not stop a loaded
 * instance from serving; cross-instance propagation is #332, `restartRequired`
 * is the cross-instance story until then), then the lifecycle event,
 * emitted post-commit like every other writer here.
 *
 * Enable/disable are idempotent: a request that matches current state
 * returns it unchanged — no write, no event (a mutation event whose before
 * and after agree is noise). The flag write is guarded on the prior state
 * inside the transaction so a race cannot double-emit; the loser resolves
 * to the winner's outcome.
 *
 * Uninstall (tombstone, not delete): purges every `PluginGrant` (durable
 * denials included — reinstall is fresh consent) and the `PluginPermission`
 * catalog and every plugin secret, retains the row and, by default, the
 * server's settings and the unit config rows; switches every
 * household and user unit enablement off, so a reinstall finds each unit off
 * and switching one on again is a consent act (#1328); clears any staged
 * update (once cleared, no row names the staged artifact's directory,
 * so the plugin artifact sweep, #1094, removes it); force-disables in
 * the same write — the
 * loader's boot query treats that as an invariant — and sets
 * `restartRequired` so diagnostics show the running instance still holds
 * the old module until next boot. No hot unload, by design. No living row
 * names the installed artifact's directory after this either, but the
 * running module still reads from it, so the sweep keeps it until that
 * boot.
 */
@Injectable()
export class PluginLifecycleService {
  private readonly logger = new Logger(PluginLifecycleService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly registry: PluginInstanceRegistry,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly secrets: PluginSecretService,
    private readonly emitter: EventEmitter2,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  async enable(input: PluginLifecycleActionInput): Promise<Plugin> {
    return this.setEnabled(input, true);
  }

  async disable(input: PluginLifecycleActionInput): Promise<Plugin> {
    return this.setEnabled(input, false);
  }

  /**
   * Writes the server's settings: the document, the plugin secrets, or both,
   * in one transaction (#581). Answers the row and each declared server
   * secret's status.
   */
  async updateConfig(input: PluginConfigWriteInput): Promise<PluginConfigWriteResult> {
    const initiatedAt = new Date();
    await this.assertServerAdmin(input.actorId);
    const plugin = await this.loadLiving(input.slug);

    const validated = revalidateStoredManifest(
      plugin,
      this.options,
      (pluginSlug, detail, issues) => new PluginLifecycleManifestError(pluginSlug, detail, issues),
    );

    // The server's settings are judged by the manifest's `server` part; a
    // manifest without one has no server settings, document or secrets, to
    // write (#581).
    const target = writableSettingsSchemaTargetOf(validated.manifest, 'server');
    const secretRead = {
      declared: validated.manifest.config.server?.secrets ?? [],
      pluginId: plugin.id,
      unit: SERVER_UNIT,
    };

    // The document's issues and the secrets' are refused together, so a form
    // that sends both hears about everything at once.
    const issues = [
      ...(input.config === undefined ? [] : this.configSchema.validate({ ...target, config: input.config })),
      ...(input.secrets === undefined
        ? []
        : this.secrets.validateChanges(plugin.slug, secretRead.declared, input.secrets)),
    ];

    if (issues.length > 0) {
      throw new PluginConfigValidationError(plugin.slug, issues);
    }

    const secretChanges = sentSecretChanges(input.secrets);

    // Server settings the active schema rejects, or a required server secret
    // that isn't set, keep an enabled plugin from loading, and only a restart
    // loads it once a write like this one cures them. So a write that changes
    // anything, the document or a secret, to an enabled plugin with no loaded
    // instance where its category runs says a restart is required (#697,
    // #581). Asked before the transaction because the answer may read load
    // records; the claim below re-checks the switch under the row lock, since
    // a switch-off committing in between leaves nothing to restart. A loaded
    // plugin takes the new settings through the reload channel and needs no
    // restart.
    const awaitsLoad = plugin.enabled && !(await this.isLoaded(plugin));

    // Last-writer-wins still holds between PATCHes: no version precondition,
    // matching the system-settings PATCH. What it does not hold across is a
    // plugin manifest replacement: the document above was validated against
    // the plugin manifest read before this transaction, so the row is claimed
    // first and compared against exactly that read (#578).
    //
    // The claim is `FOR NO KEY UPDATE`, the mode the config write takes
    // anyway. `FOR SHARE` would be upgraded by that write, and two PATCHes
    // each holding a share lock would deadlock. `FOR UPDATE` would also make
    // every grant or unit insert for this plugin wait out the PATCH, because
    // it conflicts with the `FOR KEY SHARE` their foreign key takes. This mode
    // still queues a second PATCH and still waits for activation's
    // `FOR UPDATE`, an uninstall's write and the unit paths' `FOR SHARE`.
    //
    // The claim has seen `uninstalled_at` NULL and holds the row until commit,
    // so no uninstall can land before the write and the write needs no guard
    // of its own. It also reads `config`, so the event's before-snapshot is
    // the document this write replaced, not the one the pre-transaction read
    // saw: a PATCH queued behind another reports the change from that one's
    // document. It reads `enabled` for the restart above: the server switch's
    // writes wait on this lock, so the value holds until commit.
    //
    // The secrets are written after the claim, in this transaction (#581).
    // Every writer of the Server unit's secrets is this PATCH, so the claim
    // queues two of them, and a switch-on's claim, which reads the server's
    // set secret names under the same row's share lock, sees a write either
    // whole or not at all.
    const outcome = await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        (ClaimedPluginRow & { config: Prisma.JsonValue; enabled: boolean })[]
      >`SELECT uninstalled_at, version, installed_at, config, enabled, manifest_json = ${bindManifest(plugin.manifestJson)}::jsonb AS manifest_matches
        FROM plugins WHERE id = ${plugin.id} FOR NO KEY UPDATE`;
      const row = rows[0];

      if (row === undefined) {
        throw new PluginLifecycleNotFoundError(plugin.slug);
      }

      if (row.uninstalled_at !== null) {
        throw new PluginLifecycleTombstonedError(plugin.slug, row.uninstalled_at);
      }

      const moved = classifyManifestMove(row, plugin);

      if (moved !== null) {
        throw new PluginLifecyclePluginChangedError(plugin.slug, moved, plugin.version, row.version);
      }

      // The document the claim found, sent again, is no change (#903).
      const documentChanged = input.config !== undefined && !isSameConfigDocument(row.config, input.config);

      // A sent value always writes, so it is always a change; a clear of a
      // secret that isn't set is none. The times before the write are what
      // the event's before-snapshot names (#581).
      const secretsBefore = secretChanges === null ? null : await this.secrets.timestamps(tx, secretRead);
      const secretsWritten =
        secretChanges === null
          ? []
          : await this.secrets.write(tx, { changes: secretChanges, pluginId: plugin.id, unit: SERVER_UNIT });

      // A write that changes nothing writes nothing more, announces nothing,
      // and answers the row as it stands (#903).
      if (!documentChanged && secretsWritten.length === 0) {
        return {
          changed: false as const,
          updated: await tx.plugin.findUniqueOrThrow({ where: { id: plugin.id } }),
          status: await this.secrets.status(tx, secretRead),
        };
      }

      const restart = awaitsLoad && row.enabled;
      const updated =
        documentChanged || restart
          ? await tx.plugin.update({
              where: { id: plugin.id },
              data: {
                // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue can't take Record<string, unknown>; the document is JSON the plugin's config schema has checked (#1321)
                ...(documentChanged ? { config: input.config as Prisma.InputJsonValue } : {}),
                ...(restart ? { restartRequired: true } : {}),
              },
            })
          : await tx.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      // One read answers the response's status and the event's after-snapshot.
      const status = await this.secrets.status(tx, secretRead);
      const secretsAfter = secretTimestampsOf(status);

      return {
        changed: true as const,
        before: { config: row.config, secrets: secretsBefore ?? secretsAfter },
        secretsAfter,
        updated,
        status,
      };
    });

    // The reload needs no direct publish: the lifecycle listener is the
    // single publish site for the config channel and reacts to this event,
    // which a change to secrets alone emits too (#581).
    if (outcome.changed) {
      const { before, secretsAfter, updated } = outcome;

      this.emitter.emit(
        PluginConfigUpdatedEvent.eventName,
        new PluginConfigUpdatedEvent(
          { id: plugin.id, slug: plugin.slug, config: before.config, secrets: before.secrets },
          { id: updated.id, slug: updated.slug, config: updated.config, secrets: secretsAfter },
          initiatedAt,
        ),
      );
    }

    return { plugin: outcome.updated, secrets: outcome.status };
  }

  /**
   * The server's settings as they stand: the stored document, and each
   * declared server secret's status, never a value (#581). Asks what the
   * write asks: a server admin, a plugin that is installed, and a manifest
   * with a server part, since a plugin without one has no server settings to
   * show. Takes no lock: a read of two tables sees a write that lands between
   * them as either whole or not at all, the way any two reads do.
   */
  async readServerSettings(slug: string, actorId: string): Promise<PluginSettingsRead> {
    await this.assertServerAdmin(actorId);
    const plugin = await this.loadLiving(slug);

    const validated = revalidateStoredManifest(
      plugin,
      this.options,
      (pluginSlug, detail, issues) => new PluginLifecycleManifestError(pluginSlug, detail, issues),
    );
    const part = validated.manifest.config.server;

    if (part === undefined) {
      throw new PluginSettingsPartMissingError(plugin.slug, 'server');
    }

    return {
      config: settingsDocumentOf(plugin.config),
      secrets: await this.secrets.status(this.db, {
        declared: part.secrets ?? [],
        pluginId: plugin.id,
        unit: SERVER_UNIT,
      }),
    };
  }

  /**
   * Each server secret the active manifest declares, with whether it is set
   * and since when, never a value (#581): what a response that shows the
   * server's settings lists beside them. An update approval answers with it
   * for the manifest it made active. No query runs for a plugin whose server
   * part declares no secret.
   *
   * Read after the write it describes has committed and announced itself,
   * so a read that fails, a stored manifest that no longer re-validates
   * included, answers null and is logged rather than turning that write's
   * answer into a 500 (#581).
   */
  serverSecretStatus(plugin: Plugin): Promise<readonly PluginSecretStatus[] | null> {
    return secretStatusAfterCommit(this.logger, plugin.slug, () => {
      const validated = revalidateStoredManifest(
        plugin,
        this.options,
        (pluginSlug, detail, issues) => new PluginLifecycleManifestError(pluginSlug, detail, issues),
      );

      return this.secrets.status(this.db, {
        declared: validated.manifest.config.server?.secrets ?? [],
        pluginId: plugin.id,
        unit: SERVER_UNIT,
      });
    });
  }

  async uninstall(input: PluginUninstallInput): Promise<PluginUninstallResult> {
    const initiatedAt = new Date();
    await this.assertServerAdmin(input.actorId);
    const plugin = await this.loadLiving(input.slug);

    const { updated, affectedUnits } = await this.db.$transaction(async (tx) => {
      const claimed = await tx.plugin.updateMany({
        where: { id: plugin.id, uninstalledAt: null },
        data: {
          enabled: false,
          uninstalledAt: initiatedAt,
          restartRequired: true,
          ...CLEARED_STAGED_UPDATE,
          // The server's own settings are the plugin row's, so a purge
          // resets them with the unit rows it deletes (#581). A plain
          // uninstall keeps the document for a reinstall (#697).
          ...(input.purgeData === true ? { config: {} } : {}),
        },
      });

      if (claimed.count !== 1) {
        throw new PluginLifecycleTombstonedError(plugin.slug, await this.readTombstone(tx, plugin.slug, initiatedAt));
      }

      // Captured AFTER the claim and BEFORE the switch-off and the purge, and
      // both halves are load-bearing. Before them because each takes away
      // what this reads: the switch-off leaves no unit enablement on (#1328),
      // and under `purgeData` the rows are gone by commit time, so the event
      // payload is the only durable record of who the removal affected.
      // After the claim because a unit writer racing this transaction is
      // ordered by the claim's row lock, not by anything earlier: the unit
      // paths read the plugin row `FOR SHARE` (#323), so one that got its
      // share lock first blocks the claim until it commits — and is then
      // visible to this read — while one arriving later blocks on the claim
      // and refuses over the tombstone it sees. Read before the claim, a
      // first enable committing in that window is purged without ever being
      // announced, and the household is never told the plugin it just turned
      // on is gone.
      const affectedHouseholds = await tx.householdPlugin.findMany({
        where: { pluginId: plugin.id, enabled: true },
        select: { householdId: true },
      });
      const affectedUsers = await tx.userPlugin.findMany({
        where: { pluginId: plugin.id, enabled: true },
        select: { userId: true },
      });

      await tx.pluginGrant.deleteMany({ where: { pluginId: plugin.id } });
      await tx.pluginPermission.deleteMany({ where: { pluginId: plugin.id } });
      // A data-gateway plugin's DataGateway row is disabled and kept, even
      // under purgeData: the game sources imported through it hang on it, and
      // a reinstall enables it again (#1083). Other categories have no row.
      await disablePluginDataGatewayRow(tx, plugin.id);

      // Every unit enablement has one of two fates. Under `purgeData` it is
      // deleted with its configuration. Otherwise it is kept and switched off,
      // its configuration kept, so nothing reads as on for a plugin that is
      // not installed and a reinstall finds every unit off: a unit that wants
      // the plugin back switches it on, a consent act under the sha then
      // installed (#1328). Either way no unit is announced on its own: the
      // uninstall event names the units the reads above found on.
      //
      // The plugin's activity is history and goes the same way: kept by a
      // plain uninstall, so a reinstall finds it, deleted with the unit rows
      // under `purgeData` (#67).
      if (input.purgeData === true) {
        await tx.householdPlugin.deleteMany({ where: { pluginId: plugin.id } });
        await tx.userPlugin.deleteMany({ where: { pluginId: plugin.id } });
        await tx.pluginActivityBucket.deleteMany({ where: { pluginId: plugin.id } });
      } else {
        await tx.householdPlugin.updateMany({
          where: { pluginId: plugin.id, enabled: true },
          data: { enabled: false },
        });
        await tx.userPlugin.updateMany({
          where: { pluginId: plugin.id, enabled: true },
          data: { enabled: false },
        });
      }

      // An uninstalled plugin has no code that could use a credential, so
      // every uninstall deletes its secrets, purge or not (#581). After the
      // claim, which holds the plugin row, and after the unit rows are
      // written, so a secret goes last in the lock order: an account deletion
      // cascades `user_plugins` and then `plugin_secrets`, in that order too.
      await this.secrets.deleteAllFor(tx, plugin.id);

      const row = await tx.plugin.findUniqueOrThrow({ where: { id: plugin.id } });

      const units: PluginUnit[] = [
        ...affectedHouseholds.map((unit): PluginUnit => ({ scopeType: 'Household', householdId: unit.householdId })),
        ...affectedUsers.map((unit): PluginUnit => ({ scopeType: 'User', userId: unit.userId })),
      ];

      return { updated: row, affectedUnits: units };
    });

    // Drop the loaded instance from serving; the module itself stays in
    // memory until restart (no hot unload) — `restartRequired` records that.
    if (this.registry.has(plugin.slug)) {
      this.registry.unregister(plugin.slug);
    }

    this.emitter.emit(
      PluginUninstalledEvent.eventName,
      new PluginUninstalledEvent(
        { id: plugin.id, slug: plugin.slug, version: plugin.version },
        affectedUnits,
        initiatedAt,
      ),
    );

    this.logger.log(
      `Uninstalled plugin '${plugin.slug}'@${plugin.version}: ${affectedUnits.length} enabled unit(s) affected` +
        (input.purgeData === true ? ', unit config, server settings and plugin activity purged' : ''),
    );

    return { plugin: updated, affectedUnits };
  }

  private async setEnabled(input: PluginLifecycleActionInput, enabled: boolean): Promise<Plugin> {
    const initiatedAt = new Date();
    await this.assertServerAdmin(input.actorId);
    const plugin = await this.loadLiving(input.slug);

    if (plugin.enabled === enabled) {
      return plugin;
    }

    // Cold enable: the loader boots only enabled rows, so a plugin disabled
    // at boot (or quarantined) has no loaded instance to flip, and the DB
    // will say enabled while nothing serves. restartRequired makes that gap
    // visible; the loader's success path clears it on the boot that loads
    // the plugin. A warm flip serves immediately and needs no flag.
    //
    // A category this process loads is loaded when this process's registry
    // holds it. Any other category loads in another process (#1083), which
    // this one knows only through its load records: loaded means a running
    // process of the process role that loads the category has this install
    // ready.
    // A disable asks neither.
    const coldEnable = enabled && !(await this.isLoaded(plugin));

    const updated = await this.db.$transaction(async (tx) => {
      const claimed = await tx.plugin.updateMany({
        where: { id: plugin.id, enabled: !enabled, uninstalledAt: null },
        data: { enabled, ...(coldEnable ? { restartRequired: true } : {}) },
      });

      if (claimed.count !== 1) {
        return null;
      }

      return tx.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
    });

    // Lost the race: the state moved underneath us. Re-reading resolves to
    // the winner's outcome (or its fresh tombstone) — the winner emitted.
    if (updated === null) {
      return this.loadLiving(input.slug);
    }

    if (this.registry.has(plugin.slug)) {
      this.registry.setEnabled(plugin.slug, enabled);
    }

    // The server's switch is a consent unit switch no consent act caused (#1153).
    const change = {
      scopeType: 'Server',
      before: { id: plugin.id, slug: plugin.slug, enabled: plugin.enabled },
      after: { id: updated.id, slug: updated.slug, enabled: updated.enabled },
    } as const;

    if (enabled) {
      this.emitter.emit(PluginUnitSwitchedOnEvent.eventName, new PluginUnitSwitchedOnEvent(change, null, initiatedAt));
    } else {
      this.emitter.emit(PluginUnitSwitchedOffEvent.eventName, new PluginUnitSwitchedOffEvent(change, initiatedAt));
    }

    return updated;
  }

  /** Whether this install of the plugin is loaded where its category runs (#1083). */
  private async isLoaded(plugin: Plugin): Promise<boolean> {
    if (this.options.loadCategories.includes(plugin.category)) {
      return this.registry.has(plugin.slug);
    }

    return hasLivePluginLoad(this.db, plugin, roleLoading(plugin.category));
  }

  private async assertServerAdmin(actorId: string): Promise<void> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginLifecycleAuthorityError(actorId);
    }
  }

  /** Loads the row for a living (non-tombstoned) plugin or throws the not-found/tombstoned guard. */
  private async loadLiving(slug: string): Promise<Plugin> {
    const plugin = await this.db.plugin.findUnique({ where: { slug } });

    if (plugin === null) {
      throw new PluginLifecycleNotFoundError(slug);
    }

    if (plugin.uninstalledAt !== null) {
      throw new PluginLifecycleTombstonedError(plugin.slug, plugin.uninstalledAt);
    }

    return plugin;
  }

  /**
   * For race-path errors: the winner's actual tombstone time when readable,
   * the loser's clock otherwise. Reads through the CALLER'S transaction
   * client — the open transaction already holds a pooled connection, and
   * reaching around it for a second one risks starving the pool at exactly
   * the moment it is contended. Read Committed makes the winner's commit
   * visible to this statement regardless.
   */
  private async readTombstone(tx: Prisma.TransactionClient, slug: string, fallback: Date): Promise<Date> {
    const row = await tx.plugin.findUnique({ where: { slug }, select: { uninstalledAt: true } });

    return row?.uninstalledAt ?? fallback;
  }
}
