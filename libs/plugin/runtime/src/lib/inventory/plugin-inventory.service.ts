import type { PluginUnit } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type {
  JudgedSecretSets,
  PluginActiveManifest,
  PluginNotRunningInRole,
  PluginProcessRole,
  PluginUnitDormancy,
} from '@bge/database';
import {
  DatabaseService,
  listLivePluginLoads,
  listNotRunning,
  loadJudgedSecretNames,
  PluginCategory,
  PluginNotRunningReason,
  PluginScope,
  pluginUnitDormancyOf,
  Prisma,
  retainedConfigOf,
} from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import { parsePluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { resolveLocalizedString } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable } from '@nestjs/common';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { LatestConsentActPlugin } from '../consent/latest-consent-acts';
import { latestConsentActs } from '../consent/latest-consent-acts';
import { PluginConsentStandingService } from '../consent/plugin-consent-standing.service';
import type { PluginConsentStanding, PluginConsentStandingReport } from '../consent/plugin-consent-standing.types';
import type { PluginProvenance } from '../events/plugin.events';
import type { ExecutionModeReading } from '../execution/execution-mode';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR } from '../execution/execution-mode';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import { PluginDirectoryLayoutError } from '../loader/loader.errors';
import { restartProcessRoles } from '../loader/process-role';
import { activeManifestOf } from '../manifest/active-manifest';
import { revalidateStoredManifest } from '../manifest/stored-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN } from '../plugin-module.options';
import type { PluginUnitStateCode } from '../units/plugin-unit-state';
import { derivePluginUnitState } from '../units/plugin-unit-state';
import type { OfferSettings } from '../update-check/release-offer';
import { readOfferSettings } from '../update-check/release-offer';
import type { PluginUpdateCheckReading } from '../update-check/update-check-reading';
import { updateCheckReadingOf } from '../update-check/update-check-reading';
import {
  PluginInventoryManifestError,
  PluginInventoryNotFoundError,
  PluginInventoryTombstonedError,
} from './inventory.errors';

/**
 * The paging a caller resolved, as a STRUCTURAL slice rather than an import
 * of the HTTP DTO. `PaginationQueryDto` satisfies it by its `skip`/`pageSize`
 * getters, so the edge passes its query object straight through — but the
 * runtime lib stays free of `@bge/shared`, whose DTOs carry Swagger and
 * class-validator metadata that has no business in the domain layer. Same
 * posture as the runtime's transport-agnostic errors.
 */
export interface PluginInventoryPaging {
  readonly pageSize: number;
  readonly skip: number;
}

/**
 * Rows plus the count of everything matching, shaped to satisfy `@bge/shared`'s
 * `PaginatedRows<T>` structurally so the edge can hand it to `paginated()`
 * with no adapter.
 */
export interface PluginInventoryRows<T> {
  readonly rows: T[];
  readonly total: number;
}

/**
 * The caller's half of a unit list: it takes the scope the list names, ANDs the
 * caller's permission ceiling onto it, and returns the result. The API edge
 * supplies it with the scope composer, which also records that the read was
 * composed, so the envelope's guard can tell.
 *
 * The runtime cannot build the ceiling itself, because it stays off the
 * permissions lib (#409). It still names the scope, which is a domain rule
 * and not the edge's to re-derive. Taking a function rather than a finished
 * `where` keeps it that way: the edge sees the scope only to compose it, and
 * one that skips composing records nothing and the envelope fails. The list
 * runs its own scope beside what comes back, so an edge that dropped it could
 * not widen the list either.
 */
export type PluginInventoryCeiling = (scope: Prisma.PluginWhereInput) => Prisma.PluginWhereInput;

/**
 * The server list's ceiling. It takes no scope: the server list is every
 * installed plugin, so the edge composes an unscoped read and says why, and
 * the tombstone filter goes beside what it returns.
 */
export type PluginServerInventoryCeiling = () => Prisma.PluginWhereInput;

export interface PluginInventoryOptions {
  /** Requester's resolved catalog locale; falls back to the host default. */
  readonly locale?: string;
}

export interface PluginServerInventoryOptions extends PluginInventoryOptions {
  /**
   * Include tombstoned plugins (D-CH). Default false, and available on the
   * SERVER list alone.
   *
   * The unit lists answer "what can this unit participate in", and a
   * tombstoned plugin can never be participated in again — its consent is
   * purged and no enable path exists — so a flag admitting them there would
   * only hand a non-admin uninstall history with nothing behind it. The
   * single-plugin read takes no equivalent either; see
   * {@link PluginInventoryTombstonedError}.
   */
  readonly includeUninstalled?: boolean;
}

/** A staged update awaiting consent, as the list surfaces it. */
export interface PluginInventoryPendingUpdate {
  /** `pendingSince`, never `updatedAt` — the latter moves on any row touch. */
  readonly since: Date;

  /**
   * The staging approve and reject must name (#357). Reported here as well as
   * on the staged-update read because this read never parses the staged
   * manifest: a staging whose manifest no longer validates — after a BGE
   * upgrade past its range, say — can't be presented, but it can still be
   * rejected with this id.
   */
  readonly stagingId: string;

  readonly version: string;
}

/**
 * What every inventory read may show anyone who can see the plugin at all:
 * which plugin it is, what it is called, and whether it is still installed.
 *
 * The split below is a privilege boundary, not tidiness. The server list is
 * gated on a server-only column of `Plugin`, which `read:plugin` and staff
 * pass; the two unit lists are not — they read through
 * `read:plugin:installed`, which every user holds and which reaches the
 * identity columns alone, because a user reading their own consent surface
 * needs no server-admin permission. So the operational picture (provenance, install
 * time, restart-required, staged updates) belongs to
 * {@link PluginInventoryEntry} alone, and the unit shapes extend THIS type
 * rather than that one — a field added to the server entry cannot reach an
 * ungated audience by inheritance.
 */
export interface PluginInventoryIdentity {
  readonly category: PluginCategory;
  readonly description: string | null;

  /**
   * Localized manifest `displayName` / `description`, or `null` when the
   * stored manifest could not be read (D-CG). Nullable rather than absent so
   * one client shape handles both, with {@link manifestUnreadable} as the
   * unambiguous discriminator.
   */
  readonly displayName: string | null;

  readonly id: string;

  /**
   * The D-CG marker: this row's stored manifest failed re-validation, so its
   * localized fields are missing and nothing manifest-derived about it can be
   * trusted. Identity columns are still true — they come from the row, not
   * the JSON — which is what makes the row actionable (an admin can still
   * uninstall it) instead of merely broken.
   *
   * Reconciling this with #79's `loadFailed` / `loadError` vocabulary is
   * #380: a load failure is a boot-time outcome the loader recorded, while
   * this is discovered at read time by whoever read the row.
   */
  readonly manifestUnreadable: boolean;

  readonly scope: PluginScope;
  readonly slug: string;
}

/**
 * A plugin running at server scope, as signed-in server discovery names it
 * (#78): which plugin it is, its plugin category, and what it is called.
 * Narrower than {@link PluginInventoryIdentity} on purpose. Every signed-in
 * actor reads it, so it carries no row id, no scope and no unreadable marker:
 * a plugin whose stored plugin manifest cannot be read is not running for
 * anyone and is left out instead.
 */
export interface RunningServerPlugin {
  readonly category: PluginCategory;

  /** The plugin manifest's `displayName` in the requested locale, else the default locale's. */
  readonly displayName: string;

  readonly slug: string;
}

/**
 * The server viewpoint (`read:plugin`): identity plus the operational and
 * provenance picture an admin manages the install from.
 */
export interface PluginInventoryEntry extends PluginInventoryIdentity {
  /** The server-level kill switch. Unit enablement layers under it. */
  readonly enabled: boolean;

  /**
   * Where the plugin runs, worked out on this read (#197): the effective
   * mode, a server admin's override and the manifest's request. `requested` is
   * `null` when the manifest is silent, and when it can't be read.
   */
  readonly executionMode: ExecutionModeReading;

  readonly installedAt: Date;

  /**
   * The process roles that load the plugin but are not running it, and why
   * (#197), from their own records. Filled only while the plugin is switched
   * on and its effective execution mode is still a separate process: one
   * switched off, or overridden to in-process, after a process skipped it
   * reports nothing here, since the advice no longer applies.
   */
  readonly notRunning: readonly PluginNotRunning[];

  readonly pendingUpdate: PluginInventoryPendingUpdate | null;
  readonly provenance: PluginProvenance;

  /**
   * The process roles to restart so the server runs what it has recorded:
   * empty unless {@link restartRequired} (#1096).
   */
  readonly restartProcessRoles: readonly PluginProcessRole[];

  readonly restartRequired: boolean;

  /** Non-null only when the caller opted into tombstones (D-CH). */
  readonly uninstalledAt: Date | null;

  /** The Server unit's own standing (#1336). */
  readonly unit: PluginInventoryServerUnitState;

  /**
   * The update check's settings, and what the last check found (#1099). Shows
   * a release only while it is newer than {@link version}.
   */
  readonly updateCheck: PluginUpdateCheckReading;

  /** Currently ACTIVE manifest version. */
  readonly version: string;
}

/**
 * One process role that loads a plugin but is not running it (#197), as the
 * process recorded it, with a stable `code` for a client to announce or
 * rephrase. `message` says in plain language what is wrong and what fixes
 * it, rendered in the request's locale where the response is sent.
 */
export interface PluginNotRunning extends PluginNotRunningInRole {
  readonly code: string;
  readonly message: I18nMessage;
}

/**
 * The stable code and the message key of each reason a process gives (#197).
 * Each message may name `{processRole}` and `{minNodeMajor}`.
 */
export const NOT_RUNNING_COPY: Readonly<
  Record<PluginNotRunningReason, { readonly code: string; readonly key: I18nPath }>
> = {
  [PluginNotRunningReason.SeparateProcessUnavailable]: {
    code: 'PLUGIN_NOT_RUNNING_SEPARATE_PROCESS_UNAVAILABLE',
    key: 'errors.plugin.not_running_separate_process_unavailable',
  },
};

/**
 * The Server unit's own standing, worked out when read (#1336), by the rule
 * the feature-state read applies to the Server unit. It has no unit
 * enablement, so no `anchored` or `enabled`: the Server switch is its own
 * switch, reported as the entry's `enabled`, and a switched-off plugin reads
 * `off`. An uninstalled plugin, listed only on request, reads `off`, dormancy
 * `null` and owes nothing.
 */
export interface PluginInventoryServerUnitState {
  /**
   * What the server still owes the plugin for the manifest's server-scope
   * requested permissions. Empty for a row whose manifest cannot be read,
   * since nothing manifest-derived about it can be trusted. `lastActAt` is a
   * recorded cause, not worked out from the manifest, so it is reported for
   * every row, an unreadable or uninstalled one included (#1153).
   */
  readonly consent: PluginConsentStandingReport;

  /**
   * `unavailable` when the stored manifest cannot be read or its settings
   * schema cannot be used, `needs_configuration` when the server's settings
   * (`Plugin.config`) do not fit the active schema (#697), and `null`
   * otherwise and for an uninstalled plugin.
   */
  readonly dormancy: PluginUnitDormancy | null;

  /**
   * `off`, `on`, `review_pending`, `needs_configuration` or `unavailable`, as
   * the feature-state read reports for the Server unit.
   */
  readonly state: PluginUnitStateCode;
}

/**
 * A unit's own enablement state, LEFT JOINed onto the plugin, with the
 * state code and consent standing worked out when read (#1149).
 */
export interface PluginInventoryUnitState {
  /**
   * Whether a unit enablement exists at all. False is a real, common state:
   * the unit's own switch-on, a consent act, is the only creator of its
   * enablement (#1150), so a unit that never switched a plugin on is
   * unanchored on it — which is why this is distinct from `enabled: false`.
   */
  readonly anchored: boolean;

  /**
   * What this unit still owes the plugin, for the manifest's checks the unit
   * consumes. Empty for a row whose manifest cannot be read, since nothing
   * manifest-derived about it can be trusted ({@link PluginInventoryIdentity.manifestUnreadable}).
   * `lastActAt` is still reported: an act is a recorded cause, not something
   * worked out from the manifest (#1153).
   */
  readonly consent: PluginConsentStandingReport;

  /**
   * What keeps the unit from running apart from the two switches, its own
   * and the Server switch (#1151): `unavailable` when the server cannot run
   * it for this unit whatever its settings say (the stored manifest cannot be
   * read, the manifest has no surface at the unit's scope, or its config
   * schema cannot be used), `needs_configuration` when the household's or
   * user's settings do not fit the active schema (#228), `null` when nothing
   * does. Worked out on every read from the active manifest and the unit's
   * document, and reported whether or not the unit is switched on, so a
   * client can say what a switch-on would meet. It leaves one refusal out: a
   * first switch-on the manifest requires settings for
   * (`config.household.required` or `config.user.required`) is refused when
   * it brings none, whatever the rule says about `{}`.
   */
  readonly dormancy: PluginUnitDormancy | null;

  readonly enabled: boolean;

  /**
   * The one code a client announces for this unit: `off`, `on`,
   * `review_pending`, `needs_configuration` or `unavailable`. It carries the
   * unit's dormancy, its consent standing (#1149) and the server switch: a
   * switched-on unit under a plugin a server admin switched off reads
   * `unavailable`, as does a dormant one whose `dormancy` is `unavailable`;
   * `serverEnabled` and `dormancy` say which cause applies.
   */
  readonly state: PluginUnitStateCode;
}

export interface PluginUnitInventoryEntry extends PluginInventoryIdentity {
  /**
   * The server switch, under which this unit's own enablement layers. Carried
   * because it is the operative fact for a unit's screen — enabling a unit
   * while the server has the plugin off does nothing, and without this the UI
   * can only report that silence as a mystery. Named apart from
   * `unit.enabled` so the two switches can never be misread for each other.
   */
  readonly serverEnabled: boolean;

  readonly unit: PluginInventoryUnitState;
}

/**
 * The household entry adds nothing to the unit entry. Dormancy is worked out
 * on the read from the active manifest and the household's document, and
 * reported through `unit.dormancy` and `unit.state` (`unavailable` for a
 * manifest with no household surface or an unusable config schema,
 * `needs_configuration` for a document the active schema does not accept), so
 * the list reports the same state the serving predicate uses (#1149, #1151).
 *
 * Dormant unit enablements are listed rather than filtered out deliberately:
 * one that exists and serves nothing is exactly what a household admin needs
 * to see.
 */
export type PluginHouseholdInventoryEntry = PluginUnitInventoryEntry;

/** The single-plugin read: the list entry plus what the manifest adds. */
export interface PluginInventoryDetail extends PluginInventoryEntry {
  /**
   * Localized manifest features. Empty when the manifest declares none —
   * never when it could not be read, because that path throws here (D-CG).
   */
  readonly features: readonly PluginInventoryFeature[];
}

export interface PluginInventoryFeature {
  readonly description: string;
  readonly displayName: string;
  readonly name: string;
}

/**
 * Columns every inventory shape reads. `manifestJson` rides along because the
 * localized `displayName`/`description` come from it and there is no
 * projection of them on the row — one document per listed plugin, bounded by
 * the page size.
 */
const IDENTITY_SELECT = {
  id: true,
  slug: true,
  category: true,
  scope: true,
  // Needed by the manifest re-validation cross-check, never copied into a
  // unit response — `revalidateStoredManifest` compares it against the
  // manifest's own version and would be toothless without it.
  version: true,
  manifestJson: true,
  // The server's settings, which the dormancy rule judges for every unit
  // (#697), so every read that reports a unit's dormancy needs them, the unit
  // reads included. Selected for the rule alone and never copied into a
  // response: the server's settings are a server admin's to read, and every
  // mapper here builds its fields one by one, so none can carry them.
  config: true,
} satisfies Prisma.PluginSelect;

/**
 * The server read adds the operational and provenance columns. The unit reads
 * deliberately do NOT select these: not fetching what you must not serve is
 * the half of the privilege split that survives someone widening a mapper by
 * accident.
 */
const SERVER_SELECT = {
  ...IDENTITY_SELECT,
  enabled: true,
  uninstalledAt: true,
  restartRequired: true,
  // With `category`, what the execution mode is worked out from (#197).
  executionModeOverride: true,
  installedAt: true,
  installedFromUrl: true,
  installedSha256: true,
  registrySlug: true,
  pendingVersion: true,
  pendingSince: true,
  // Read only to decide whether an update is staged; never served.
  pendingSha256: true,
  pendingStagingId: true,
  // What the update check reading is worked out from (#1099).
  updateCheckEnabled: true,
  extraReleaseChannels: true,
  lastUpdateCheckAt: true,
  latestKnownVersion: true,
  latestKnownChannel: true,
  latestKnownUrl: true,
  latestKnownSha256: true,
  latestKnownRegistrySlug: true,
  latestKnownBgeCompat: true,
  latestKnownReleaseNotes: true,
  securityAdvisory: true,
  knownAdvisories: true,
  updateCheckProblems: true,
} satisfies Prisma.PluginSelect;

/**
 * `enabled`, surfaced as `serverEnabled` — no provenance, no staging.
 * `installedAt` is read only to leave out a consent act from an earlier
 * install (#1153) and never reaches a unit response.
 */
const UNIT_SELECT = { ...IDENTITY_SELECT, enabled: true, installedAt: true } satisfies Prisma.PluginSelect;

/**
 * A user's unit enablement holds a switch and the user's own document, which the
 * dormancy rule judges against the active user part (#228); consent standing
 * is worked out when read (#1149). `config` is selected for the rule alone
 * and never reaches a response, as for a household.
 */
const USER_UNIT_STATE_SELECT = { enabled: true, config: true } as const satisfies Prisma.UserPluginSelect;

/**
 * A household's unit enablement holds its document too, which the dormancy rule judges
 * against the active schema (#1151). `config` is selected for that alone and
 * never reaches a response: a household's settings belong to the settings
 * routes, and {@link PluginInventoryService.toUnitInventoryEntry} builds the
 * unit state field by field so it cannot carry them.
 */
const HOUSEHOLD_UNIT_STATE_SELECT = {
  enabled: true,
  config: true,
} as const satisfies Prisma.HouseholdPluginSelect;

type IdentityRow = Prisma.PluginGetPayload<{ select: typeof IDENTITY_SELECT }>;
type ServerRow = Prisma.PluginGetPayload<{ select: typeof SERVER_SELECT }>;
type UnitRow = Prisma.PluginGetPayload<{ select: typeof UNIT_SELECT }>;
type HouseholdUnitStateRow = Prisma.HouseholdPluginGetPayload<{ select: typeof HOUSEHOLD_UNIT_STATE_SELECT }>;
type UserUnitStateRow = Prisma.UserPluginGetPayload<{ select: typeof USER_UNIT_STATE_SELECT }>;

/**
 * One listed row with what judging its unit reads (#581): its stored manifest
 * re-validated (`null` when it fails) and built into the active manifest the
 * rule takes, and the plugin secret names set for the unit and the server.
 */
interface JudgedRow<Row> {
  readonly manifest: PluginActiveManifest | null;
  readonly row: Row;
  readonly secrets: JudgedSecretSets;
  readonly validated: PluginManifestValidationResult | null;
}

/**
 * The installed-plugin inventory (#354): the reads that answer "what is on
 * this server" before any slug is known. Every other plugin read is
 * slug-addressed, which left no way to discover a slug — the C4 endpoint
 * inventory covered every action and every per-unit read and nothing that
 * enumerates.
 *
 * Three paged list surfaces, one detail read, and the unpaged list of plugins
 * running at server scope (#78), all built here rather than at the edge,
 * because the row set, the tombstone predicate, the per-row manifest
 * degradation, and the localization chain are domain rules that the
 * controllers must not each re-derive.
 *
 * **Paging (D-CD).** Rows and `total` share ONE `RepeatableRead`
 * transaction. Prisma's default batch isolation snapshots each statement
 * separately, so a concurrent install between them can report a total
 * smaller than the page in hand — the same hazard #230 closed for every
 * other list read. Ordering is by `slug`, which is `@unique` and therefore
 * already a total order: no tiebreaker needed for page boundaries to hold.
 *
 * **No caching.** These bodies are read immediately after the lifecycle
 * writes that change them.
 *
 * **Ceilings (#517).** Each paged list takes the actor's ceiling as a
 * required function and runs the `where` it returns for both the rows and the
 * count; see {@link PluginInventoryCeiling}. The one exception is
 * `listRunningOnServer`, which takes no ceiling by design: which plugins run on
 * the server is a fact of the server that every signed-in actor reads (#78).
 */
@Injectable()
export class PluginInventoryService {
  constructor(
    private readonly db: DatabaseService,
    private readonly standing: PluginConsentStandingService,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly executionPolicy: PluginExecutionPolicy,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /**
   * Every installed plugin from the server viewpoint. Each row reports the
   * Server unit's `unit.state`, `unit.dormancy` and `unit.consent` (#1336),
   * worked out from the row's own manifest after the page is read, as the
   * unit lists do. It carries no unit enablement: the Server switch is the
   * Server unit's own switch, and the row already reports it as `enabled`.
   */
  async listForServer(
    paging: PluginInventoryPaging,
    ceiling: PluginServerInventoryCeiling,
    options: PluginServerInventoryOptions = {},
  ): Promise<PluginInventoryRows<PluginInventoryEntry>> {
    const where: Prisma.PluginWhereInput = { AND: [ceiling(), this.tombstoneFilter(options)] };

    const [rows, total] = await this.db.$transaction(
      [
        this.db.plugin.findMany({
          where,
          select: SERVER_SELECT,
          orderBy: { slug: 'asc' },
          skip: paging.skip,
          take: paging.pageSize,
        }),
        this.db.plugin.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    // One read for the whole page, after the page itself: the acts are keyed
    // by plugin id and add no row to it (#1153).
    const lastActs = await latestConsentActs(this.db, SERVER_PLUGIN_UNIT, rows);
    const judged = await this.judgeRows(rows, SERVER_PLUGIN_UNIT);
    // One read for the page, as the acts are (#197).
    const notRunning = await this.notRunningOf(rows);
    // Read once for the page too: what a check found is judged against them (#1099).
    const offerSettings = await readOfferSettings(this.db, this.options.bgeVersion);

    return {
      rows: await Promise.all(
        judged.map((entry) =>
          this.toEntry(
            entry,
            lastActs.get(entry.row.id) ?? null,
            notRunning.get(entry.row.slug),
            offerSettings,
            options.locale,
          ),
        ),
      ),
      total,
    };
  }

  /**
   * The plugins running at server scope, for signed-in server discovery (#78):
   * enabled, installed, not failed at load, loaded, and with a stored plugin
   * manifest that still re-validates. A plugin whose plugin manifest no longer
   * validates is left out rather than degraded, because the ability path refuses
   * it too, so it is not running; one bad row never takes out the rest of the
   * list.
   * So is one whose server settings the active schema cannot use or rejects
   * (#697): the dormancy rule finds its Server unit dormant and every other
   * unit `unavailable`, so it serves no unit until a server admin saves
   * settings that conform.
   *
   * A failed load is checked apart from the switch. The loader quarantines a
   * plugin by switching it off and marking the failure, and an admin who
   * switches it back on leaves the failure marked until a restart loads it.
   *
   * Loaded means a running process of the role that loads the plugin's
   * category has finished loading this install (#1325), which the plugin load
   * records say. The api's own instance registry would not do: data-gateway
   * plugins load in the coordinator. So a plugin switched on and waiting for a
   * restart is left out, as is one whose separate process has gone until the
   * next one has loaded it. An updated plugin stays listed while its old
   * version runs, since an update keeps the install's `installedAt`, unless
   * the update moves it to a category another process role loads: then it is
   * off the list until that role has loaded it.
   *
   * Deliberately not composed under the actor's ceiling, unlike the lists
   * above. Which plugins run on the server is a fact of the server that every
   * signed-in actor reads, an anonymous user included, and an anonymous user
   * holds no plugin read at all. What it reveals is bounded by the shape: slug,
   * plugin category and display name, no unit state and nothing operational.
   *
   * No page and no count, so there is no transaction to hold its reads
   * consistent.
   */
  async listRunningOnServer(locale?: string): Promise<RunningServerPlugin[]> {
    const rows = await this.db.plugin.findMany({
      where: { scope: PluginScope.Server, enabled: true, uninstalledAt: null, loadFailed: false },
      select: { ...IDENTITY_SELECT, installedAt: true },
      orderBy: { slug: 'asc' },
    });
    const loaded = await listLivePluginLoads(this.db, rows);

    const resolveText = this.textResolver(locale);
    const judged = await this.judgeRows(
      rows.filter((row) => loaded.has(row.slug)),
      SERVER_PLUGIN_UNIT,
    );

    return judged.flatMap((entry) => {
      const { row, validated } = entry;

      return validated === null || this.dormancyOf(entry, SERVER_PLUGIN_UNIT, null) !== null
        ? []
        : [{ slug: row.slug, category: row.category, displayName: resolveText(validated.manifest.displayName) }];
    });
  }

  /**
   * The household viewpoint: every plugin the household axis admits, with
   * this household's unit enablement joined on — PLUS any plugin this
   * household already holds a row for, whatever its current scope says.
   * Driven from the plugin table, never from `HouseholdPlugin`
   * rows, so a household that has enabled nothing still sees what it could
   * enable.
   *
   * Each row reports `unit.state`, `unit.dormancy` and `unit.consent` (#1149,
   * #1151): the household's switch from its unit enablement, and the dormancy
   * and consent standing worked out from the row's own manifest on this read,
   * the dormancy judging the server's settings and then the household's
   * document (#697), one classification per listed plugin.
   */
  async listForHousehold(
    householdId: string,
    paging: PluginInventoryPaging,
    ceiling: PluginInventoryCeiling,
    options: PluginInventoryOptions = {},
  ): Promise<PluginInventoryRows<PluginHouseholdInventoryEntry>> {
    const scope: Prisma.PluginWhereInput = {
      // Unconditional, unlike the server list: no unit read serves tombstones.
      uninstalledAt: null,
      // The second arm admits what a plain `scope: Household` filter would
      // hide: a narrowing activation rewrites the plugin's scope and retires no
      // unit enablement, so the row set has to admit a plugin this household
      // holds a unit enablement for whatever its scope says today, which then
      // reads dormant (#1151).
      OR: [{ scope: PluginScope.Household }, { householdPlugins: { some: { householdId } } }],
    };
    const where: Prisma.PluginWhereInput = { AND: [scope, ceiling(scope)] };

    const [rows, total] = await this.db.$transaction(
      [
        this.db.plugin.findMany({
          where,
          select: {
            ...UNIT_SELECT,
            householdPlugins: { where: { householdId }, select: HOUSEHOLD_UNIT_STATE_SELECT },
          },
          orderBy: { slug: 'asc' },
          skip: paging.skip,
          take: paging.pageSize,
        }),
        this.db.plugin.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const unit: PluginUnit = { scopeType: 'Household', householdId };
    const lastActs = await latestConsentActs(this.db, unit, rows);
    const judged = await this.judgeRows(rows, unit);

    return {
      rows: await Promise.all(
        judged.map((entry) => {
          // `@@unique([householdId, pluginId])` makes the filtered relation at
          // most one row, so the first element is the whole answer.
          const unitRow: HouseholdUnitStateRow | undefined = entry.row.householdPlugins[0];

          return this.toUnitInventoryEntry(
            entry,
            unitRow,
            unit,
            retainedConfigOf(unitRow),
            lastActs.get(entry.row.id) ?? null,
            options.locale,
          );
        }),
      ),
      total,
    };
  }

  /**
   * The acting user's own viewpoint. Row set is EVERY installed
   * plugin, with no scope narrowing: user-scope consent is legal at any
   * plugin scope (#225), so unlike the household axis there is no such thing
   * as a plugin whose SCOPE a user cannot be anchored under — and therefore
   * no orphan state to flag.
   *
   * There IS a narrowing this does not apply, and #381 owns it: a user's
   * switch-on is refused for a plugin whose active manifest requests nothing
   * at user scope (#1150), so no user can switch such a plugin on and it is
   * noise here. That predicate lives in `manifest_json` and
   * is not expressible as a `WHERE`, so post-filtering it would falsify the
   * `total` the page reports. The field-level exposure is already closed — this read
   * serves no version, provenance, install history or tombstones — so what
   * #381 weighs is the enumeration alone.
   *
   * Each row reports `unit.state`, `unit.dormancy` and `unit.consent` (#1149,
   * #1151). The dormancy rule admits a user at any plugin scope and judges
   * the server's settings, then the user's own document and secrets by the
   * user part (#697, #228): a manifest that cannot be read, settings of the
   * server the active schema rejects, or a schema that cannot be used reads
   * `unavailable`, and a user's own settings the user part rejects read
   * `needs_configuration`. A row with no unit enablement, or a switched-off
   * one, reads `off`, and any other reads `review_pending` while a required
   * user-scope permission is owed or an optional one the user granted has a
   * risk that rose (#1661).
   */
  async listForUser(
    userId: string,
    paging: PluginInventoryPaging,
    ceiling: PluginInventoryCeiling,
    options: PluginInventoryOptions = {},
  ): Promise<PluginInventoryRows<PluginUnitInventoryEntry>> {
    const scope: Prisma.PluginWhereInput = { uninstalledAt: null };
    const where: Prisma.PluginWhereInput = { AND: [scope, ceiling(scope)] };

    const [rows, total] = await this.db.$transaction(
      [
        this.db.plugin.findMany({
          where,
          select: { ...UNIT_SELECT, userPlugins: { where: { userId }, select: USER_UNIT_STATE_SELECT } },
          orderBy: { slug: 'asc' },
          skip: paging.skip,
          take: paging.pageSize,
        }),
        this.db.plugin.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const unit: PluginUnit = { scopeType: 'User', userId };
    const lastActs = await latestConsentActs(this.db, unit, rows);
    const judged = await this.judgeRows(rows, unit);

    return {
      rows: await Promise.all(
        judged.map((entry) => {
          const unitRow: UserUnitStateRow | undefined = entry.row.userPlugins[0];

          return this.toUnitInventoryEntry(
            entry,
            unitRow,
            unit,
            retainedConfigOf(unitRow),
            lastActs.get(entry.row.id) ?? null,
            options.locale,
          );
        }),
      ),
      total,
    };
  }

  /**
   * One installed plugin, addressed by slug, with the manifest detail a
   * list page has no room for.
   *
   * Order of refusals matters. The tombstone check runs BEFORE manifest
   * re-validation, so an uninstalled plugin whose stored manifest has since
   * gone stale renders 410 rather than 500 — the same ordering the
   * feature-state derivation uses, and for the same reason: a stale document
   * must not turn "uninstalled" into corrupted-server-state.
   *
   * Then, unlike the list reads, a corrupt manifest THROWS (D-CG). Degrading
   * is the right answer when one bad row would otherwise take out a page of
   * good ones; here the bad row is the entire response, and a 200 describing
   * a plugin whose manifest could not be read would be a body with nothing
   * in it worth trusting.
   */
  async getBySlug(slug: string, locale?: string): Promise<PluginInventoryDetail> {
    const row = await this.db.plugin.findUnique({ where: { slug }, select: SERVER_SELECT });

    if (row === null) {
      throw new PluginInventoryNotFoundError(slug);
    }

    if (row.uninstalledAt !== null) {
      throw new PluginInventoryTombstonedError(slug, row.uninstalledAt);
    }

    const validated = revalidateStoredManifest(
      row,
      this.options,
      (pluginSlug, detail, issues) => new PluginInventoryManifestError(pluginSlug, detail, issues),
    );
    const manifest = activeManifestOf(validated, this.configSchema);
    const secrets = (
      await loadJudgedSecretNames(this.db, { plugins: [{ id: row.id, manifest }], units: [SERVER_PLUGIN_UNIT] })
    ).of(SERVER_PLUGIN_UNIT, row.id);

    const resolveText = this.textResolver(locale);

    const notRunning = await this.notRunningOf([row]);
    const offerSettings = await readOfferSettings(this.db, this.options.bgeVersion);

    return {
      ...this.identityOf(row),
      ...this.serverColumns(row, validated, notRunning.get(row.slug), offerSettings),
      unit: await this.serverUnitStateOf(
        { row, validated, manifest, secrets },
        await this.serverLastActAt(row),
        locale,
      ),
      displayName: resolveText(validated.manifest.displayName),
      description: resolveText(validated.manifest.description),
      manifestUnreadable: false,
      features: validated.manifest.features.map((feature) => ({
        name: feature.name,
        displayName: resolveText(feature.displayName),
        description: resolveText(feature.description),
      })),
    };
  }

  /**
   * Whether the plugin with this slug lies under the actor's ceiling.
   *
   * It answers for the edge's key-scope check on the routes that address one
   * plugin by slug (#789) and serves nothing. A type-level gate passes a key
   * whatever plugin its scope names, and the services behind those routes read
   * by slug alone, so without it a key scoped to one plugin reads and writes
   * every other. The edge composes the ceiling with the slug as its scope; the
   * slug also goes beside what comes back, as the lists run their scope, so a
   * ceiling that dropped it could not answer for another plugin.
   *
   * It does not tell an unknown slug from one outside the ceiling. The edge
   * answers both with the route's own not-found error, so a key cannot tell
   * which plugins are installed beyond its scope.
   */
  async existsUnderCeiling(slug: string, ceiling: PluginInventoryCeiling): Promise<boolean> {
    const scope: Prisma.PluginWhereInput = { slug };
    const row = await this.db.plugin.findFirst({ where: { AND: [scope, ceiling(scope)] }, select: { id: true } });

    return row !== null;
  }

  /** D-CH: tombstones are excluded unless the SERVER caller asks for them. */
  private tombstoneFilter({ includeUninstalled }: PluginServerInventoryOptions): Prisma.PluginWhereInput {
    return includeUninstalled === true ? {} : { uninstalledAt: null };
  }

  /**
   * The D-CG degradation, shared by every list read. A manifest that fails
   * re-validation costs its row the localized fields and nothing else — the
   * identity columns come from the row, not the JSON, so they stay true and
   * the row stays actionable.
   *
   * Tombstoned rows are localized like any other when the caller opted into
   * them: their consent is purged, but the stored manifest is retained, and a
   * name is what makes "uninstalled 3 days ago" legible.
   */
  private localize(
    validated: PluginManifestValidationResult | null,
    locale?: string,
  ): Pick<PluginInventoryIdentity, 'displayName' | 'description' | 'manifestUnreadable'> {
    if (validated === null) {
      return { displayName: null, description: null, manifestUnreadable: true };
    }

    const resolveText = this.textResolver(locale);

    return {
      displayName: resolveText(validated.manifest.displayName),
      description: resolveText(validated.manifest.description),
      manifestUnreadable: false,
    };
  }

  /**
   * The stored manifest re-validated, or `null` when it fails. Read
   * once per list row and shared by the localized fields, the dormancy and
   * the consent standing, so they cannot disagree about whether the row is
   * readable.
   */
  private validatedOrNull(row: IdentityRow): PluginManifestValidationResult | null {
    try {
      return revalidateStoredManifest(
        row,
        this.options,
        (pluginSlug, detail, issues) => new PluginInventoryManifestError(pluginSlug, detail, issues),
      );
    } catch (err) {
      if (err instanceof PluginInventoryManifestError) {
        return null;
      }

      throw err;
    }
  }

  /**
   * Each listed row's stored manifest re-validated, once, with the plugin
   * secret names judging `unit` reads for the whole list (#581): one query
   * for the rows whose active manifest requires a secret, and none when no
   * row does. Read before any row is worked out, so a page never asks once
   * per row.
   */
  private async judgeRows<Row extends IdentityRow>(rows: readonly Row[], unit: PluginUnit): Promise<JudgedRow<Row>[]> {
    const read = rows.map((row) => {
      const validated = this.validatedOrNull(row);

      return { row, validated, manifest: validated === null ? null : activeManifestOf(validated, this.configSchema) };
    });
    const names = await loadJudgedSecretNames(this.db, {
      plugins: read.map(({ row, manifest }) => ({ id: row.id, manifest })),
      units: [unit],
    });

    return read.map((entry) => ({ ...entry, secrets: names.of(unit, entry.row.id) }));
  }

  /** The columns every viewpoint may see, without reading the manifest. */
  private identityOf(
    row: IdentityRow,
  ): Omit<PluginInventoryIdentity, 'displayName' | 'description' | 'manifestUnreadable'> {
    return { id: row.id, slug: row.slug, category: row.category, scope: row.scope };
  }

  /**
   * Where the plugin artifact came from, as read back off the row. One shape,
   * with no kind to tell apart, because every plugin is installed from an
   * artifact (#696) and the database requires its checksum.
   */
  private provenanceOf(row: ServerRow): PluginProvenance {
    const sha256 = parsePluginArtifactSha256(row.installedSha256);

    if (sha256 === null) {
      // Unreachable: the database refuses any other form
      // (plugins_installed_sha256_format, #1117), so a list read never fails
      // for one row. Kept as the backstop the brand needs: refused as the
      // resolver refuses it, never served unvouched for.
      throw new PluginDirectoryLayoutError(row.slug, 'the installed checksum is not 64 lowercase hex characters');
    }

    return { sha256, url: row.installedFromUrl, registrySlug: row.registrySlug };
  }

  /**
   * Which process roles are not running each row that reports it, and why
   * (#197). The rest are left out, so they report nothing however fresh a
   * record of an earlier skip is; with none left nothing is read.
   */
  private notRunningOf(rows: readonly ServerRow[]): Promise<ReadonlyMap<string, readonly PluginNotRunningInRole[]>> {
    return listNotRunning(
      this.db,
      rows.filter((row) => this.reportsNotRunning(row)),
    );
  }

  /**
   * Whether a row reports what isn't running it (#197): only while it is
   * switched on and the policy says a process may be not running it. A
   * server admin's override to in-process makes the advice moot until the
   * restart that loads it, which writes no reason.
   */
  private reportsNotRunning(row: ServerRow): boolean {
    return row.enabled && this.executionPolicy.mayBeNotRunning(row);
  }

  /** A process role's record as the inventory reports it: with its stable code and a plain message (#197). */
  private toNotRunning({ processRole, reason }: PluginNotRunningInRole): PluginNotRunning {
    const { code, key } = NOT_RUNNING_COPY[reason];

    return {
      processRole,
      reason,
      code,
      message: t(key, { processRole, minNodeMajor: SEPARATE_PROCESS_MIN_NODE_MAJOR }),
    };
  }

  /**
   * The operational half, reachable only from the `read:plugin` surface. The
   * execution mode's `requested` comes from the manifest, `null` when it
   * can't be read; `notRunning` only for a row that reports it (#197).
   */
  private serverColumns(
    row: ServerRow,
    validated: PluginManifestValidationResult | null,
    notRunning: readonly PluginNotRunningInRole[] = [],
    offerSettings: OfferSettings,
  ): Omit<PluginInventoryEntry, keyof PluginInventoryIdentity | 'unit'> {
    return {
      version: row.version,
      enabled: row.enabled,
      executionMode: this.executionPolicy.modeOf(row, validated?.manifest ?? {}),
      notRunning: this.reportsNotRunning(row) ? notRunning.map((entry) => this.toNotRunning(entry)) : [],
      uninstalledAt: row.uninstalledAt,
      restartRequired: row.restartRequired,
      restartProcessRoles: restartProcessRoles(row),
      installedAt: row.installedAt,
      provenance: this.provenanceOf(row),
      updateCheck: updateCheckReadingOf(row, validated?.manifest ?? null, offerSettings, 'recorded'),
      // A staged row without a checksum is no staged update, as approval and the
      // pending read treat it (#696). The database sets the five staged columns
      // together or not at all (plugins_staged_update_all_or_nothing, #357), so
      // a staged update always has its time and its staging id; testing them
      // narrows the types to say so.
      pendingUpdate:
        row.pendingVersion === null ||
        row.pendingSha256 === null ||
        row.pendingSince === null ||
        row.pendingStagingId === null
          ? null
          : { version: row.pendingVersion, since: row.pendingSince, stagingId: row.pendingStagingId },
    };
  }

  private async toEntry(
    judged: JudgedRow<ServerRow>,
    lastActAt: Date | null,
    notRunning: readonly PluginNotRunningInRole[] | undefined,
    offerSettings: OfferSettings,
    locale?: string,
  ): Promise<PluginInventoryEntry> {
    const { row, validated } = judged;

    return {
      ...this.identityOf(row),
      ...this.serverColumns(row, validated, notRunning, offerSettings),
      ...this.localize(validated, locale),
      unit: await this.serverUnitStateOf(judged, lastActAt, locale),
    };
  }

  /** The Server unit's latest consent act for one plugin since its install: the single-row read behind `getBySlug`. */
  private async serverLastActAt(plugin: LatestConsentActPlugin): Promise<Date | null> {
    return (await latestConsentActs(this.db, SERVER_PLUGIN_UNIT, [plugin])).get(plugin.id) ?? null;
  }

  /**
   * The Server unit's standing (#1336). The Server switch is the Server unit's
   * own switch, so it is both `enabled` and `serverEnabled` and a switched-off
   * plugin reads `off`, as the feature-state read reports it; the unit is
   * always anchored, since it has no unit enablement to lack. An uninstalled
   * plugin resolves nothing: its consent decisions are purged and nothing is
   * worked out for it.
   */
  private async serverUnitStateOf(
    judged: JudgedRow<ServerRow>,
    lastActAt: Date | null,
    locale?: string,
  ): Promise<PluginInventoryServerUnitState> {
    const { row } = judged;

    if (row.uninstalledAt !== null) {
      // Acts survive an uninstall, so the last install's latest one is still
      // reported (#1153).
      return { state: 'off', dormancy: null, consent: { outstanding: [], optionalOff: [], lastActAt } };
    }

    // The Server unit holds no document but the server's, which the rule
    // judges from the row (#697).
    return this.unitStandingOf(
      judged,
      SERVER_PLUGIN_UNIT,
      { anchored: true, enabled: row.enabled, serverEnabled: row.enabled },
      null,
      lastActAt,
      locale,
    );
  }

  /**
   * A unit list row: identity, the server switch, and nothing else from the
   * operational set — those columns are not even selected for these reads —
   * plus the unit's state, dormancy and consent standing (#1149, #1151).
   *
   * The dormancy and the standing are worked out here, per row, from the
   * manifest already re-validated for the localized fields, so the three
   * cannot disagree about whether the row is readable. A row whose manifest
   * cannot be read keeps its marker, owes nothing, since nothing
   * manifest-derived about it can be trusted, and reads dormancy and state
   * `unavailable` rather than `on`: the ability path refuses such a manifest,
   * so a client announcing the code alone must not hear that the unit runs
   * (PR #1155 review). A config schema the server cannot use makes only its
   * own row `unavailable`; the rest of the page is unaffected. The per-row
   * classification is accepted for now; caching is deferred.
   *
   * `unitDocument` is the household's or user's document the rule judges
   * after the server's settings, `{}` when it has no unit enablement (#228).
   */
  private async toUnitInventoryEntry(
    judged: JudgedRow<UnitRow>,
    unitRow: { readonly enabled: boolean } | undefined,
    unit: PluginUnit,
    unitDocument: Prisma.JsonValue,
    lastActAt: Date | null,
    locale?: string,
  ): Promise<PluginUnitInventoryEntry> {
    const { row, validated } = judged;
    // A missing unit enablement reads `anchored: false`, not a disabled unit.
    // Built field by field: the unit's document and the server's settings
    // are selected for the dormancy rule and must never reach a response
    // (#1151, #697, #228).
    const anchored = unitRow !== undefined;
    const enabled = unitRow?.enabled ?? false;
    const standing = await this.unitStandingOf(
      judged,
      unit,
      { anchored, enabled, serverEnabled: row.enabled },
      unitDocument,
      lastActAt,
      locale,
    );

    return {
      ...this.identityOf(row),
      serverEnabled: row.enabled,
      ...this.localize(validated, locale),
      unit: { anchored, enabled, ...standing },
    };
  }

  /**
   * One unit's state, dormancy and consent standing, worked out from the
   * manifest the row already re-validated, for every inventory read: the
   * household and user rows and the Server unit alike (#1149, #1151, #1336).
   * A manifest that cannot be read reads dormancy `unavailable` and owes
   * nothing, since nothing manifest-derived about it can be trusted; its
   * `lastActAt` still stands, as a recorded cause (#1153).
   *
   * `unitDocument` is read for a Household or User unit alone; see
   * {@link dormancyOf}.
   */
  private async unitStandingOf(
    judged: JudgedRow<Pick<IdentityRow, 'id' | 'config'>>,
    unit: PluginUnit,
    switches: { readonly anchored: boolean; readonly enabled: boolean; readonly serverEnabled: boolean },
    unitDocument: Prisma.JsonValue,
    lastActAt: Date | null,
    locale?: string,
  ): Promise<Pick<PluginInventoryUnitState, 'state' | 'dormancy' | 'consent'>> {
    const { row, validated } = judged;
    const dormancy = this.dormancyOf(judged, unit, unitDocument);
    const standing: PluginConsentStanding =
      validated === null
        ? { outstanding: [], optionalOff: [] }
        : await this.standing.resolve(row.id, unit, validated.permissionChecks, locale);

    return {
      state: derivePluginUnitState({ ...switches, dormancy, standing }),
      dormancy,
      consent: { ...standing, lastActAt },
    };
  }

  /**
   * One unit's dormancy, worked out by the rule from the row's active
   * manifest (`null` when it cannot be read, which the rule reads as
   * `unavailable`) and the server's settings (`Plugin.config` and the Server
   * unit's plugin secrets, judged for every unit, #697, #581).
   * `unitDocument` and the unit's own secret names are read for a Household
   * or User unit alone, each by its own settings part (#228).
   */
  private dormancyOf(
    judged: JudgedRow<Pick<IdentityRow, 'config'>>,
    unit: PluginUnit,
    unitDocument: Prisma.JsonValue,
  ): PluginUnitDormancy | null {
    const { row, manifest, secrets } = judged;

    return pluginUnitDormancyOf({
      scopeType: unit.scopeType,
      manifest,
      serverDocument: row.config,
      serverSecrets: secrets.serverSecrets,
      unitDocument,
      unitSecrets: secrets.unitSecrets,
    });
  }

  private textResolver(locale?: string) {
    return (value: Parameters<typeof resolveLocalizedString>[0]): string =>
      resolveLocalizedString(value, {
        locale: locale ?? this.options.defaultLocale,
        defaultLocale: this.options.defaultLocale,
      });
  }
}
