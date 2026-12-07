import type { Prisma, PrismaClient } from '../client';
import type { PluginActiveManifest, PluginConfigVerdict, PluginHeldSettings } from './plugin-active-manifest-reader';
import type { PluginUnitCoordinates } from './plugin-grant.constants';
import { loadJudgedSecretNames } from './plugin-secret-names';

/**
 * A unit's enablement state for one plugin, components preserved (feature
 * state reports them separately).
 *
 * Dormancy is not a component: it is worked out from the active manifest, the
 * server's settings and `retainedConfig` by {@link pluginUnitDormancyOf}
 * (#1151, #697), which the caller runs with the manifest it reads. The plugin
 * secrets the rule also judges are read apart, by `loadJudgedSecretNames`,
 * once the manifest says which parts require any (#581).
 *
 * Consent is not a component either: a unit that still owes a required
 * permission keeps serving on the grants it gave, and the ability denies what
 * it has not granted (#1149; removes #1061, #1063, #1147). "Consented" is
 * answered by `PluginConsentStandingService` in `@bge/plugin`, not here.
 */
export interface PluginUnitEnablement {
  /** A unit enablement exists for `(unit, pluginId)`. Always `true` for Server units, which have none to store. */
  readonly anchored: boolean;

  readonly enabled: boolean;

  /**
   * The unit's own document, which {@link pluginUnitDormancyOf} judges by the
   * unit's own settings part (#1151, #228): a household or user unit
   * enablement's `config` exactly as stored (a stored JSON `null` included,
   * which the rule rejects), and `{}` for a household or user with no unit
   * enablement. `null` for the Server unit, which holds no document of its
   * own here: the server's document is `Plugin.config`, which the rule judges
   * for every unit (#697).
   */
  readonly retainedConfig: Prisma.JsonValue | null;
}

/** The two state codes a dormant unit reports (#1151): a subset of the unit state codes the runtime reports. */
export const PLUGIN_UNIT_DORMANCY_CODES = ['unavailable', 'needs_configuration'] as const;
export type PluginUnitDormancy = (typeof PLUGIN_UNIT_DORMANCY_CODES)[number];

/**
 * What {@link derivePluginUnitDormancy} reads. The type is keyed on `scopeType`
 * so a Household or User unit always carries its own settings: build `unit`
 * from the scope type, never from `retainedConfig === null`, since a stored
 * JSON `null` is a document the rule must reject, not an absent one (#697,
 * #228).
 */
export type PluginUnitDormancyInput = {
  /** `null` when the stored manifest cannot be read. */
  readonly manifest: PluginActiveManifest | null;

  /** The server's settings: `Plugin.config` as stored. Judged for every scope. */
  readonly server: PluginHeldSettings;
} & (
  | {
      readonly scopeType: 'Household' | 'User';

      /** The household's or user's own settings, the document `{}` when it has no unit enablement. */
      readonly unit: PluginHeldSettings;
    }
  | {
      readonly scopeType: 'Server';

      /** The Server unit's settings are `server`, judged for every unit. */
      readonly unit: null;
    }
);

/**
 * Whether a unit is dormant, worked out from the active manifest and the
 * settings the unit depends on rather than stored (#1151, #697):
 * `'unavailable'` when the unit cannot run whatever its settings say,
 * `'needs_configuration'` when the settings that are the unit's own are what
 * their part rejects, `null` otherwise. Each part judges its own document and
 * its own required plugin secrets (#581), and a part the manifest leaves out
 * judges as conforming.
 *
 * - Any unit is `'unavailable'` when the stored manifest cannot be read.
 * - The server's settings (`Plugin.config`) are judged by the `server` part
 *   for every unit, since every unit runs on them. When that schema cannot be
 *   used, every unit is `'unavailable'`. When it rejects them, the Server
 *   unit reads `'needs_configuration'`, because the settings are its own, and
 *   every Household and User unit reads `'unavailable'`: a server admin has
 *   to fix them, and the household or user cannot.
 * - A User unit's own settings are judged by the `user` part:
 *   `'unavailable'` when that schema cannot be used, `'needs_configuration'`
 *   when it rejects them (#228). No surface is tested first: a user's unit
 *   is a surface at every plugin scope (#225).
 * - A Household unit is `'unavailable'` when the manifest has no household
 *   surface, tested before the household's document so a server-scope
 *   plugin's household document is never judged. Its own settings are judged
 *   by the `household` part: `'unavailable'` when that schema cannot be used,
 *   `'needs_configuration'` when it rejects them.
 *
 * Pure, and in this lib so every reader of "served" calls the same rule: the
 * reader side cannot import the runtime, which supplies the manifest through
 * {@link PluginActiveManifest}.
 */
export function derivePluginUnitDormancy(input: PluginUnitDormancyInput): PluginUnitDormancy | null {
  const { manifest, scopeType, server } = input;

  if (manifest === null) {
    return 'unavailable';
  }

  const serverVerdict = manifest.judgeSettings('server', server);

  switch (serverVerdict) {
    case 'schema-unusable':
      return 'unavailable';

    case 'rejected':
      return scopeType === 'Server' ? 'needs_configuration' : 'unavailable';

    case 'conforms':
      break;

    default:
      throw new RangeError(`Unhandled plugin config verdict for the server document: ${JSON.stringify(serverVerdict)}`);
  }

  switch (input.scopeType) {
    case 'Server':
      return null;

    case 'User':
      return dormancyOfOwnSettings(manifest.judgeSettings('user', input.unit));

    case 'Household':
      if (!manifest.householdSurface) {
        return 'unavailable';
      }

      return dormancyOfOwnSettings(manifest.judgeSettings('household', input.unit));

    default:
      throw new RangeError(`Unhandled plugin unit scope type: ${JSON.stringify(scopeType)}`);
  }
}

/**
 * The dormancy a household's or user's own settings give its unit, once the
 * server's have conformed: `'unavailable'` when the unit's part's schema
 * cannot be used, whatever the settings say, and `'needs_configuration'` when
 * it rejects them, since the unit itself can fix them.
 */
function dormancyOfOwnSettings(verdict: PluginConfigVerdict): PluginUnitDormancy | null {
  switch (verdict) {
    case 'schema-unusable':
      return 'unavailable';
    case 'rejected':
      return 'needs_configuration';
    case 'conforms':
      return null;
    default:
      throw new RangeError(`Unhandled plugin config verdict: ${JSON.stringify(verdict)}`);
  }
}

/**
 * The stored settings {@link pluginUnitDormancyOf} hands the dormancy rule:
 * the server's document and the names of the plugin secrets set for it, and,
 * for a household or user unit, that unit's own (#581, #228). Keyed on
 * `scopeType` so a Household or User unit always names its own document, the
 * one {@link retainedConfigOf} reads, a stored JSON `null` included, and its
 * own secret names: the rule picks the settings part from `scopeType`. A
 * caller holding any scope type passes its `retainedConfig` and the
 * `unitSecrets` that `loadJudgedSecretNames` answered; the Server arm ignores
 * them.
 *
 * The secret names are required, never defaulted, so a caller that forgets
 * them fails to compile rather than judging every required secret missing
 * (#581). A caller passes an empty set without reading where the active
 * manifest's part requires no secret (`loadJudgedSecretNames` does both).
 */
export type PluginUnitDocuments = {
  /** `null` when the stored manifest cannot be read. */
  readonly manifest: PluginActiveManifest | null;

  /** `Plugin.config` as stored, judged for every scope. */
  readonly serverDocument: Prisma.JsonValue;

  /** The names of the plugin secrets set for the Server unit, judged for every scope (#581). */
  readonly serverSecrets: ReadonlySet<string>;
} & (
  | {
      readonly scopeType: 'Household' | 'User';

      /** The household's or user's own document, as {@link retainedConfigOf} reads it (#228). */
      readonly unitDocument: Prisma.JsonValue;

      /** The names of the plugin secrets set for the household or user (#581, #228). */
      readonly unitSecrets: ReadonlySet<string>;
    }
  | {
      readonly scopeType: 'Server';

      /** Ignored: the Server unit's settings are the server's. */
      readonly unitDocument?: Prisma.JsonValue;

      /** Ignored, as `unitDocument` is. */
      readonly unitSecrets?: ReadonlySet<string>;
    }
);

/**
 * One unit's dormancy from its stored settings (#697, #581): the one place
 * every reader of "served", the switch-on gates and the plugin loader build
 * the rule's input, so they cannot build it differently. The callers supply
 * the documents and the secret names they read.
 *
 * The input is built from `scopeType`, never from the unit's document: a
 * stored JSON `null` is a document the rule rejects, not an absent one.
 */
export function pluginUnitDormancyOf(documents: PluginUnitDocuments): PluginUnitDormancy | null {
  const { manifest } = documents;
  const server: PluginHeldSettings = { document: documents.serverDocument, secrets: documents.serverSecrets };

  if (documents.scopeType === 'Server') {
    return derivePluginUnitDormancy({ scopeType: 'Server', manifest, server, unit: null });
  }

  // A scope type outside the union reaches the rule, which throws for it.
  return derivePluginUnitDormancy({
    scopeType: documents.scopeType,
    manifest,
    server,
    unit: { document: documents.unitDocument, secrets: documents.unitSecrets },
  });
}

/**
 * The document a household or user unit holds, which
 * {@link pluginUnitDormancyOf} judges as that unit's own (#1151, #228): the
 * unit enablement's `config` exactly as stored, and `{}` when the household
 * or user has no unit enablement, since a new one is created holding `{}`.
 *
 * Never write it as `row?.config ?? {}`: `config` is a Json column, and a
 * stored JSON `null` is a document the rule rejects, which `??` would read as
 * the empty one.
 */
export function retainedConfigOf(row: { readonly config: Prisma.JsonValue } | null | undefined): Prisma.JsonValue {
  return row === null || row === undefined ? {} : row.config;
}

/**
 * The plugin half of the serving predicate: the plugin is enabled and not
 * uninstalled. Shared by the plugin ability read (#60) and the permission
 * catalog's count of the consent decisions an edit affects (#772), so the two
 * cannot disagree on which plugins serve.
 */
export function isPluginServing(plugin: { readonly enabled: boolean; readonly uninstalledAt: Date | null }): boolean {
  return plugin.enabled && plugin.uninstalledAt === null;
}

/**
 * The unit half of the serving predicate collapsed to a boolean: the unit is
 * switched on and {@link pluginUnitDormancyOf} finds no dormancy in it
 * (#1151). Dormancy is independent of the switch: a household's switch
 * survives a scope narrowing or a schema tightening, so a switched-on unit can
 * still serve nothing. Consent is not a component (#1149). Shared for the
 * reason {@link isPluginServing} is.
 */
export function isPluginUnitServed(
  state: Pick<PluginUnitEnablement, 'enabled'>,
  dormancy: PluginUnitDormancy | null,
): boolean {
  return state.enabled && dormancy === null;
}

/** What {@link judgePluginUnitServed} judges: the plugin, its active manifest, and one unit's enablement. */
export interface PluginUnitServedInput {
  /** The active manifest as the caller read it; `null` when it cannot be read, which serves no unit. */
  readonly manifest: PluginActiveManifest | null;

  /** The plugin row: its switch, whether it is uninstalled, and the server's settings, judged for every unit. */
  readonly plugin: {
    readonly config: Prisma.JsonValue;
    readonly enabled: boolean;
    readonly id: string;
    readonly uninstalledAt: Date | null;
  };

  readonly unit: PluginUnitCoordinates;

  /** The unit's enablement, as {@link loadPluginUnitEnablement} reads it. */
  readonly unitEnablement: PluginUnitEnablement;
}

/**
 * Whether a unit of a plugin is served (#225, #1151, #581, #228): the plugin
 * is enabled and installed ({@link isPluginServing}), the unit is switched
 * on, and the dormancy rule finds nothing in the server's settings or the
 * unit's own, with the plugin secrets set counted where the active manifest
 * requires one. The ability read (`PermissionsService`) and the settings
 * plugin code reads through `unit()` both ask it here, so plugin code is
 * never handed settings for a unit the ability would not serve.
 *
 * Each caller reads the manifest itself, since one warns where it cannot and
 * the other refuses. The secret names are read only where the manifest
 * requires a secret in a part the unit is judged by, so a plugin that
 * requires none costs no query, and nothing is read for a plugin or unit
 * that is switched off.
 */
export async function judgePluginUnitServed(
  db: Pick<Prisma.TransactionClient, 'pluginSecret'>,
  input: PluginUnitServedInput,
): Promise<boolean> {
  const { manifest, plugin, unit, unitEnablement } = input;

  if (!isPluginServing(plugin) || !unitEnablement.enabled) {
    return false;
  }

  const secrets = (await loadJudgedSecretNames(db, { plugins: [{ id: plugin.id, manifest }], units: [unit] })).of(
    unit,
    plugin.id,
  );
  const dormancy = pluginUnitDormancyOf({
    scopeType: unit.scopeType,
    manifest,
    serverDocument: plugin.config,
    serverSecrets: secrets.serverSecrets,
    unitDocument: unitEnablement.retainedConfig,
    unitSecrets: secrets.unitSecrets,
  });

  return isPluginUnitServed(unitEnablement, dormancy);
}

/**
 * The unit half of the serving predicate (#225): the
 * `HouseholdPlugin`/`UserPlugin` enablement for `(unit, pluginId)`, with a
 * missing one reading as not anchored and not enabled — for these scopes the
 * enablement IS the unit's participation. Server units have no unit
 * enablement; the plugin-level predicate (enabled, not uninstalled) is the
 * caller's half.
 *
 * Shared between the ability read path's serving predicate (#60,
 * `PermissionsService`) and the feature-state derivation for the same
 * reason `grantScopeCoordinatesForUnit` lives here: the two surfaces must
 * agree on what "served" means, and the reader side cannot import the
 * runtime. Callers work out the unit's dormancy with
 * {@link pluginUnitDormancyOf} and collapse both to a boolean with
 * {@link isPluginUnitServed}, or report the components separately.
 */
export async function loadPluginUnitEnablement(
  db: Pick<PrismaClient, 'householdPlugin' | 'userPlugin'>,
  pluginId: string,
  unit: PluginUnitCoordinates,
): Promise<PluginUnitEnablement> {
  switch (unit.scopeType) {
    case 'Server':
      return { anchored: true, enabled: true, retainedConfig: null };

    case 'Household': {
      const row = await db.householdPlugin.findUnique({
        where: { householdId_pluginId: { householdId: unit.householdId, pluginId } },
        select: { enabled: true, config: true },
      });

      return {
        anchored: row !== null,
        enabled: row?.enabled ?? false,
        retainedConfig: retainedConfigOf(row),
      };
    }

    case 'User': {
      const row = await db.userPlugin.findUnique({
        where: { userId_pluginId: { userId: unit.userId, pluginId } },
        select: { enabled: true, config: true },
      });

      return {
        anchored: row !== null,
        enabled: row?.enabled ?? false,
        retainedConfig: retainedConfigOf(row),
      };
    }

    default:
      throw new RangeError(`Unhandled plugin unit scope type: ${JSON.stringify(unit)}`);
  }
}
