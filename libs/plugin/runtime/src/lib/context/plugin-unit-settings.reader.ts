import type { HouseholdPluginUnit, PluginUnit, UserPluginUnit } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import type { PluginActiveManifest, Prisma } from '@bge/database';
import {
  DatabaseService,
  isPluginServing,
  isPluginUnitServed,
  loadJudgedSecretNames,
  loadPluginUnitEnablement,
  pluginUnitDormancyOf,
} from '@bge/database';
import { PluginUnitNotServedError } from '@boardgamesempire/plugin-contract';
import type { PluginManifest, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { isPlainJsonObject } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { deepFreeze, PluginConfigService } from '../config/plugin-config.service';
import { declaredSecretsOf } from '../config/settings-part';
import { activeManifestOf } from '../manifest/active-manifest';
import { describeInvalidStoredManifest, revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { createUndecryptableSecretLog } from '../secrets/undecryptable-secret-log';

const EMPTY_SETTINGS: Readonly<Record<string, unknown>> = Object.freeze({});

/** What this reader's `invalid` factory throws, so the catch below takes only its own failure. */
class StoredManifestUnreadableError extends Error {}

/** A household or user unit that is served: the settings it holds are its own (#228). */
interface ServedOwnUnit {
  /** The unit's own document, as stored. */
  readonly document: Prisma.JsonValue;

  /** The active manifest, re-validated on this read. */
  readonly manifest: PluginManifest;

  readonly part: Extract<PluginSettingsPart, 'household' | 'user'>;
  readonly unit: HouseholdPluginUnit | UserPluginUnit;
}

/** The unit a call is served for: the Server unit, answered from the snapshots, or a household's or a user's own. */
type ServedUnit = { readonly scopeType: 'Server' } | ({ readonly scopeType: 'Household' | 'User' } & ServedOwnUnit);

/**
 * What `context.config.unit()` and `context.secrets.unit()` read (#581,
 * #228): the settings and plugin secrets of the consent unit the plugin is
 * acting for, or a `PluginUnitNotServedError` when that unit is not served.
 *
 * The unit is the plugin actor's, from CLS, and only the plugin's own: a call
 * outside an actor scope, or under another actor (a user, or another
 * plugin), has no unit of this plugin's to read and is refused.
 *
 * "Served" is the ability read's judgement (`PermissionsService`'s
 * `getPluginGrantSnapshot` and `isUnitServed`), built from the same shared
 * pieces: the plugin is enabled and installed (`isPluginServing`), the unit
 * is switched on, and `pluginUnitDormancyOf` finds no dormancy in the
 * server's settings or the unit's own, with the plugin secrets set counted
 * where the active manifest requires one (`loadJudgedSecretNames`). So
 * plugin code is never handed settings for a unit the ability would not
 * serve (#390, #1151).
 *
 * Nothing is cached: every call reads the plugin row, its manifest, the unit
 * enablement and the secrets again, so a settings write, a rotation or a
 * switch-off is seen on the next call. The Server unit is the exception for
 * the values only: once it is judged served, it answers what `current()`
 * does, the snapshots the reload channel keeps.
 *
 * A household's or user's secret that no longer decrypts is left out and
 * logged once per name and the time it was set, by a log this reader holds
 * for the life of the process, since a plugin may read them on every request.
 */
@Injectable()
export class PluginUnitSettingsReader {
  private readonly logger = new Logger(PluginUnitSettingsReader.name);
  private readonly logUndecryptable = createUndecryptableSecretLog((line) => this.logger.error(line));

  /** Per slug, the reason its stored manifest last failed re-validation, as warned. */
  private readonly warnedInvalid = new Map<string, string>();

  constructor(
    private readonly db: DatabaseService,
    private readonly auditContext: AuditContextService,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly secretStore: PluginSecretService,
    private readonly configService: PluginConfigService,
    private readonly secretSnapshots: PluginSecretSnapshotService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /**
   * The acting unit's settings document, frozen. A household or user unit
   * whose kind the manifest has no settings part for holds no settings, and
   * answers the empty record: a document a manifest stopped declaring is
   * withheld, as its secrets are.
   */
  async config(slug: string, pluginId: string): Promise<Readonly<Record<string, unknown>>> {
    const served = await this.servedUnit(slug, pluginId);

    if (served.scopeType === 'Server') {
      return this.configService.snapshotFor(slug);
    }

    // A part the manifest leaves out judges any document as conforming, and
    // the unit holds no settings there: a retained document is withheld.
    if (served.manifest.config[served.part] === undefined) {
      return EMPTY_SETTINGS;
    }

    // The judgement rejects a declared part's document that is not a plain
    // object (configDocumentIssues), so a served unit's document is one; should
    // the judgement and the document ever disagree, the plugin is refused
    // rather than handed something other than a record.
    if (!isPlainJsonObject(served.document)) {
      throw new PluginUnitNotServedError(slug, served.scopeType);
    }

    // Read fresh on this call, so freezing it shares nothing with another reader.
    return deepFreeze(served.document);
  }

  /**
   * The acting unit's plugin secrets, frozen: each one its part declares and
   * someone has set, required or not. Every declared name is revealed, so
   * the undecryptable log sees each failing secret on every call and logs it
   * once.
   */
  async secrets(slug: string, pluginId: string): Promise<Readonly<Record<string, string>>> {
    const served = await this.servedUnit(slug, pluginId);

    if (served.scopeType === 'Server') {
      return this.secretSnapshots.snapshotFor(slug);
    }

    const { values, undecryptable } = await this.secretStore.reveal(this.db, {
      declared: declaredSecretsOf(served.manifest, served.part),
      pluginId,
      unit: served.unit,
    });
    this.logUndecryptable(slug, served.unit, undecryptable);

    return values;
  }

  /**
   * The unit the plugin is acting for, once judged served, or a
   * `PluginUnitNotServedError`. The judgement mirrors the ability read's, in
   * its order: the cheap refusals (the plugin switched off or uninstalled,
   * the unit switched off or never switched on) before the manifest is read, then
   * the dormancy rule.
   */
  private async servedUnit(slug: string, pluginId: string): Promise<ServedUnit> {
    const actor = this.auditContext.getActor();

    if (actor?.kind !== 'plugin' || actor.pluginId !== pluginId) {
      throw new PluginUnitNotServedError(slug, null);
    }

    const { unit } = actor;
    const notServed = (): PluginUnitNotServedError => new PluginUnitNotServedError(slug, unit.scopeType);
    // Independent reads: the unit enablement is keyed by (unit, pluginId).
    const [plugin, unitEnablement] = await Promise.all([
      this.db.plugin.findUnique({
        where: { id: pluginId },
        select: {
          id: true,
          slug: true,
          version: true,
          manifestJson: true,
          enabled: true,
          uninstalledAt: true,
          // The server's settings, which the dormancy rule judges for every
          // unit (#697).
          config: true,
        },
      }),
      loadPluginUnitEnablement(this.db, pluginId, unit),
    ]);

    if (plugin === null || !isPluginServing(plugin) || !unitEnablement.enabled) {
      throw notServed();
    }

    const validated = this.readManifest(plugin);
    const activeManifest: PluginActiveManifest | null =
      validated === null ? null : activeManifestOf(validated, this.configSchema);
    // Read only where the active manifest requires a secret in a part the
    // unit is judged by (#581).
    const secrets = (
      await loadJudgedSecretNames(this.db, { plugins: [{ id: plugin.id, manifest: activeManifest }], units: [unit] })
    ).of(unit, plugin.id);
    // An unreadable manifest reaches the rule as `null`, which it judges
    // unavailable for every unit.
    const dormancy = pluginUnitDormancyOf({
      scopeType: unit.scopeType,
      manifest: activeManifest,
      serverDocument: plugin.config,
      serverSecrets: secrets.serverSecrets,
      householdDocument: unitEnablement.retainedConfig,
      householdSecrets: secrets.householdSecrets,
      userDocument: unitEnablement.retainedConfig,
      userSecrets: secrets.userSecrets,
    });

    if (validated === null || !isPluginUnitServed(unitEnablement, dormancy)) {
      throw notServed();
    }

    return ownUnitOf(unit, validated.manifest, unitEnablement.retainedConfig);
  }

  /**
   * The re-validated active manifest, or `null` when the stored one fails
   * re-validation: that is corrupted server state the operator must see, and
   * the plugin is refused rather than handed settings judged by nothing.
   *
   * Warned once per slug and reason, not on every call: a plugin may call
   * `unit()` on every request. A manifest that validates again forgets the
   * slug, so a later failure is warned anew.
   */
  private readManifest(plugin: {
    readonly manifestJson: unknown;
    readonly slug: string;
    readonly version: string;
  }): ReturnType<typeof revalidateStoredManifest> | null {
    try {
      const validated = revalidateStoredManifest(
        plugin,
        this.options,
        (_pluginSlug, detail, issues) =>
          new StoredManifestUnreadableError(describeInvalidStoredManifest(detail, issues)),
      );
      this.warnedInvalid.delete(plugin.slug);

      return validated;
    } catch (error) {
      if (!(error instanceof StoredManifestUnreadableError)) {
        throw error;
      }

      if (this.warnedInvalid.get(plugin.slug) !== error.message) {
        this.warnedInvalid.set(plugin.slug, error.message);
        this.logger.warn(
          `Plugin '${plugin.slug}': its stored manifest fails re-validation, so no unit settings are handed ` +
            `to it: ${error.message}`,
        );
      }

      return null;
    }
  }
}

/** The served unit as the readers take it: the Server unit, or a household or user with its own part and document. */
function ownUnitOf(unit: PluginUnit, manifest: PluginManifest, document: Prisma.JsonValue | null): ServedUnit {
  switch (unit.scopeType) {
    case 'Server':
      return { scopeType: 'Server' };

    case 'Household':
      return { scopeType: 'Household', unit, part: 'household', manifest, document };

    case 'User':
      return { scopeType: 'User', unit, part: 'user', manifest, document };

    default:
      throw new RangeError(`Unhandled plugin unit scope type: ${JSON.stringify(unit satisfies never)}`);
  }
}
