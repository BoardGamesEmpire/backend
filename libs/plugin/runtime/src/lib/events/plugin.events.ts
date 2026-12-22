import type { PluginUnit } from '@bge/actor-context';
import { MutationEvent } from '@bge/actor-context';
import type {
  HouseholdPlugin,
  Plugin,
  PluginGrant,
  PluginGrantScope,
  PluginGrantStatus,
  RiskLevel,
  UserPlugin,
} from '@bge/database';
import { ResourceType } from '@bge/database';
import type {
  AdvisoryFailure,
  AdvisoryFinding,
  AdvisoryOutcome,
  StaticAnalysisFinding,
} from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import type { PluginConsentScopeValue } from '@boardgamesempire/plugin-manifest';
import type { UpdateEscalation } from '../update/update-escalation.types';

/**
 * Plugin lifecycle events (#59).
 *
 * Every lifecycle transition IS a row mutation on `Plugin`,
 * `HouseholdPlugin`, or `UserPlugin`, so these extend `MutationEvent` and
 * ride the existing default-auditable pipeline (#57) into `AuditLog` with
 * zero new plumbing — actor/source/correlationId come from CLS at handle
 * time, snapshots are diffed by the audit listener. The dedicated
 * `plugin_lifecycle_events` table (long-lived provenance, no retention
 * sweep) is fed by a Phase B listener on `PLUGIN_EVENT_WILDCARD` that maps
 * classes via `PLUGIN_EVENT_TO_LIFECYCLE_TYPE` and persists the
 * lifecycle-specific CONTEXT fields below (provenance, grants, audit
 * findings) which deliberately stay off the before/after snapshots and
 * therefore out of `AuditLog.payload`.
 *
 * Each kind records a cause (#1153): an install, a consent act, a switch, a
 * step of an update. A consent act's decisions and the switch or
 * configuration write it made ride its one consent-unit event
 * (`consent-unit.events.ts`), and a switch no act caused is a consent-unit
 * event at every scope, the server's included.
 */

/**
 * Where a plugin artifact came from: its link, checksum and registry (#84).
 * It describes the artifact a plugin was installed from, the one a staged
 * update carries, and the one an update approval made active (#1096). A
 * plugin artifact always has a checksum (#696). The names are the ones the
 * client reads (#1117), so the event, the lifecycle payload and the inventory
 * read share one shape.
 */
export interface PluginProvenance {
  readonly registrySlug: string | null;
  readonly sha256: PluginArtifactSha256;
  readonly url: string | null;
}

/** One consent decision captured at install time — `reason` is resolved to the server default locale. */
export interface GrantedPermissionRecord {
  readonly consentScope: PluginConsentScopeValue;
  readonly reason: string;
  readonly required: boolean;
  readonly slug: string;
}

/**
 * The advisory check a plugin artifact was installed or staged on, and what
 * the server admin confirmed about it (#1095). The install and update events
 * keep it, since the artifact's row that held the result is deleted.
 */
export interface AdvisoryCheckRecord {
  /** The packages with a High or Critical advisory that the server admin retyped, sorted. */
  readonly acknowledgedPackages: readonly string[];

  /** When the check ran, as an ISO 8601 time. */
  readonly checkedAt: string;

  /** Why the check failed; null unless its outcome is `Failed`. */
  readonly failure: AdvisoryFailure | null;

  /** What npm listed: empty when it listed nothing, null when it was not consulted (#84). */
  readonly findings: readonly AdvisoryFinding[] | null;

  readonly outcome: AdvisoryOutcome;

  /** True when the check failed and the server admin confirmed going on without it. */
  readonly skipConfirmed: boolean;

  /** The status npm answered with, for a check that failed on one; null otherwise. */
  readonly upstreamStatus: number | null;
}

/**
 * What the server admin accepted when an update activated as it was staged,
 * with no staged event to hold it (#1095).
 */
export interface AcceptedAtActivation {
  /** Forbidden import specifiers the staging admin accepted on the new version. */
  readonly acknowledgedForbiddenImports: readonly string[];

  /** Null when the caller of the staging passed no check. */
  readonly advisoryCheck: AdvisoryCheckRecord | null;
}

type PluginInstalledSnapshot = Readonly<Pick<Plugin, 'id' | 'slug' | 'version' | 'category' | 'scope' | 'enabled'>>;

/**
 * The install-specific context an installed event carries beyond the row
 * snapshot. A single object rather than a growing positional tail: the
 * pipeline has added static-analysis findings, the override record and the
 * advisory check, and each of those would otherwise be another argument nobody
 * can read at the call site.
 * Reads stay flat (`event.provenance`), so consumers are unaffected.
 */
export interface PluginInstallAuditContext {
  /**
   * Forbidden import specifiers the installing admin explicitly accepted to
   * get past the static-analysis gate — empty on an ordinary install.
   *
   * Recorded as its own field rather than left to be inferred from the
   * presence of forbidden findings above: "was this install overridden, and
   * what exactly was waved through" is a question an operator will ask of
   * the lifecycle table directly, and reconstructing it from a rule about
   * which findings can coexist with an installed row is the same implicit
   * reconstruction `decidedRiskLevel` exists to avoid on grant rows.
   */
  readonly acknowledgedForbiddenImports: readonly string[];

  /**
   * The `InstallAccept` consent act the install recorded (#1336), so the
   * lifecycle row names the act that holds what the server admin was shown.
   */
  readonly actId: string;

  /** The advisory check the artifact was installed on (#1095), or null when the install was handed none. */
  readonly advisoryCheck: AdvisoryCheckRecord | null;

  /** Server-consentable permissions granted by the installing admin. */
  readonly grantedPermissions: readonly GrantedPermissionRecord[];

  /** Ingress provenance — context for the lifecycle table, not row state. */
  readonly provenance: PluginProvenance;

  /** Everything static analysis reported: warnings, deep-scan advisories, and any overridden forbidden imports. */
  readonly staticAnalysis: readonly StaticAnalysisFinding[];
}

export class PluginInstalledEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.Installed;
  declare readonly before: null;
  declare readonly after: PluginInstalledSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;
  readonly provenance: PluginProvenance;
  readonly grantedPermissions: readonly GrantedPermissionRecord[];
  readonly advisoryCheck: AdvisoryCheckRecord | null;
  readonly staticAnalysis: readonly StaticAnalysisFinding[];
  readonly acknowledgedForbiddenImports: readonly string[];
  readonly actId: string;

  constructor(after: PluginInstalledSnapshot, context: PluginInstallAuditContext, initiatedAt: Date) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
    this.provenance = context.provenance;
    this.grantedPermissions = context.grantedPermissions;
    this.advisoryCheck = context.advisoryCheck;
    this.staticAnalysis = context.staticAnalysis;
    this.acknowledgedForbiddenImports = context.acknowledgedForbiddenImports;
    this.actId = context.actId;
  }
}

/** The server's unit enablement: the plugin row's own switch, as its consent-unit events carry it. */
export type PluginEnablementSnapshot = Readonly<Pick<Plugin, 'id' | 'slug' | 'enabled'>>;

type PluginUninstalledSnapshot = Readonly<Pick<Plugin, 'id' | 'slug' | 'version'>>;

export class PluginUninstalledEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.Uninstalled;
  declare readonly before: PluginUninstalledSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  /**
   * Every household/user unit that had the plugin enabled at uninstall
   * time — context, not row state, captured before the purge because the
   * grant and (under `purgeData`) unit-config rows are gone by the time
   * anything consumes this. The seam the uninstall-announcement flow
   * (#324) renders "who is affected" from.
   */
  readonly affectedUnits: readonly PluginUnit[];

  constructor(before: PluginUninstalledSnapshot, affectedUnits: readonly PluginUnit[], initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
    this.affectedUnits = affectedUnits;
  }
}

/**
 * The plugin secrets set for one consent unit, as an event names them: each
 * set secret's name with its ISO `updatedAt`, and never its value (#581). A
 * rotation shows as a changed time, a clear as a name gone. Only the names the
 * active manifest declares are listed.
 */
export type PluginSecretTimestamps = Readonly<Record<string, string>>;

/**
 * The server's settings as their event carries them: the document, which
 * holds no secret, and the Server unit's secrets by name and time (#581).
 */
export type PluginConfigSnapshot = Readonly<
  Pick<Plugin, 'id' | 'slug' | 'config'> & { secrets: PluginSecretTimestamps }
>;

/**
 * The server's settings changed: the document (`Plugin.config`), its plugin
 * secrets, or both (#581). A change to secrets alone emits this event too, so
 * the reload channel still fires and every process reads the new secrets.
 */
export class PluginConfigUpdatedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.ConfigUpdated;
  declare readonly before: PluginConfigSnapshot;
  declare readonly after: PluginConfigSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(before: PluginConfigSnapshot, after: PluginConfigSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A household's settings as their event carries them: the unit enablement's
 * identity and document, and the household's secrets by name and time
 * (#581). Its emitter builds exactly these fields, never a whole row.
 */
export type HouseholdPluginConfigSnapshot = Readonly<
  Pick<HouseholdPlugin, 'id' | 'householdId' | 'pluginId' | 'config'> & { secrets: PluginSecretTimestamps }
>;

/**
 * A household's settings changed outside a consent act: its document
 * (`HouseholdPlugin.config`), its plugin secrets, or both (#581). Same routing
 * key as the server's settings event.
 */
export class HouseholdPluginConfigUpdatedEvent extends MutationEvent<HouseholdPlugin> {
  static readonly eventName = PluginEvent.ConfigUpdated;
  declare readonly before: HouseholdPluginConfigSnapshot;
  declare readonly after: HouseholdPluginConfigSnapshot;
  readonly subject = ResourceType.HouseholdPlugin;
  readonly subjectId: string;

  constructor(before: HouseholdPluginConfigSnapshot, after: HouseholdPluginConfigSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A user's settings as their event carries them: the unit enablement's
 * identity and document, and the user's secrets by name and time (#228). Its
 * emitter builds exactly these fields, never a whole row.
 */
export type UserPluginConfigSnapshot = Readonly<
  Pick<UserPlugin, 'id' | 'userId' | 'pluginId' | 'config'> & { secrets: PluginSecretTimestamps }
>;

/**
 * A user's own settings changed outside a consent act: their document
 * (`UserPlugin.config`), their plugin secrets, or both (#228). Same routing
 * key as the server's and a household's settings events.
 */
export class UserPluginConfigUpdatedEvent extends MutationEvent<UserPlugin> {
  static readonly eventName = PluginEvent.ConfigUpdated;
  declare readonly before: UserPluginConfigSnapshot;
  declare readonly after: UserPluginConfigSnapshot;
  readonly subject = ResourceType.UserPlugin;
  readonly subjectId: string;

  constructor(before: UserPluginConfigSnapshot, after: UserPluginConfigSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** A household's unit enablement, as its consent-unit, re-consent and update events carry it. */
export type HouseholdPluginSwitchSnapshot = Readonly<
  Pick<HouseholdPlugin, 'id' | 'householdId' | 'pluginId' | 'enabled'>
>;

/** A user's unit enablement, as its consent-unit, re-consent and update events carry it. */
export type UserPluginSwitchSnapshot = Readonly<Pick<UserPlugin, 'id' | 'userId' | 'pluginId' | 'enabled'>>;

type PluginUpdateCheckSnapshot = Readonly<
  Pick<Plugin, 'id' | 'slug' | 'lastUpdateCheckAt' | 'latestKnownVersion' | 'latestKnownChannel' | 'securityAdvisory'>
>;

/** An update-check poll completed and its result columns were persisted (#84 polling). */
export class PluginUpdateCheckCompletedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.UpdateCheckCompleted;
  declare readonly before: PluginUpdateCheckSnapshot;
  declare readonly after: PluginUpdateCheckSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(
    before: PluginUpdateCheckSnapshot,
    after: PluginUpdateCheckSnapshot,
    /**
     * True when the surfaced version is newer than the installed one, on the
     * enabled release channels. Nothing raises this event yet: the update
     * check (#1099) is to decide it with isNewerVersion, never a string
     * comparison (#318).
     */
    public readonly updateAvailable: boolean,
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * The staged-update events' row snapshot. `pendingStagingId` says which
 * staging the event concerns (#357): a rejected version can be staged again
 * from the same artifact, with the same version and checksum, and only the
 * staging id tells the two apart in the audit trail.
 */
type PluginUpdateStagingSnapshot = Readonly<
  Pick<Plugin, 'id' | 'slug' | 'version' | 'pendingVersion' | 'pendingStagingId'>
>;

/** A validated update was staged (`pendingVersion`/`pendingManifestJson` populated), awaiting consent (#59 update flow). */
export class PluginUpdatePendingEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.UpdatePending;
  declare readonly before: PluginUpdateStagingSnapshot;
  declare readonly after: PluginUpdateStagingSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(
    before: PluginUpdateStagingSnapshot,
    after: PluginUpdateStagingSnapshot,
    /**
     * Where the staged plugin artifact came from: its checksum, which every
     * staged update has (#696), and the link and registry an update approval
     * makes the plugin's own (#1096).
     */
    public readonly provenance: PluginProvenance,
    /** What escalated — WHY this update needed staged consent. Context for the lifecycle row and the C4 surface. */
    public readonly escalations: readonly UpdateEscalation[],
    /** Forbidden import specifiers the staging admin explicitly accepted on the NEW version. */
    public readonly acknowledgedForbiddenImports: readonly string[],
    /** The advisory check the artifact was staged on (#1095), or null when the staging was handed none. */
    public readonly advisoryCheck: AdvisoryCheckRecord | null,
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** A consent decision's status and the risk it was decided at: what an approval can change on a row. */
type ConsentDecisionState = Readonly<Pick<PluginGrant, 'decidedRiskLevel' | 'status'>>;

/**
 * A consent decision an update approval changed on a row that already stood
 * (#1153): a durable denial it overturned, or a grant it re-stamped at today's
 * risk.
 * The approval is one consent act with one lifecycle event, so the change is
 * listed there, as the row stood and as the approval left it, rather than
 * announced by an event of its own.
 */
export interface ChangedDecisionRecord {
  readonly after: ConsentDecisionState;
  readonly before: ConsentDecisionState;
  readonly permissionSlug: string;
}

/**
 * A pre-consent that rejecting its staged update deleted (#1153): the consent
 * unit that gave it, the decision as it stood, and the consent act that gave
 * it. The row is gone, so the rejection's lifecycle event is the only record
 * of what went and who gave it.
 */
export interface DeletedPreConsentRecord {
  /** The staged review that gave the pre-consent; every consent decision names its act (#1336). */
  readonly actId: string;

  readonly decidedRiskLevel: RiskLevel;
  readonly permissionSlug: string;

  /**
   * Household.id or User.id. Null stands for the Server unit's empty-string
   * sentinel, as on every lifecycle row; a rejection never reaches the Server
   * unit's decisions, so it does not occur.
   */
  readonly scopeId: string | null;

  readonly scopeType: PluginGrantScope;
  readonly status: PluginGrantStatus;
}

export class PluginUpdateApprovedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.UpdateApproved;
  declare readonly before: PluginUpdateStagingSnapshot;
  declare readonly after: PluginUpdateStagingSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(
    before: PluginUpdateStagingSnapshot,
    after: PluginUpdateStagingSnapshot,
    /** The activated plugin artifact's provenance, which the plugin's row now names (#1096). */
    public readonly provenance: PluginProvenance,
    /**
     * Every server-scope permission this approval granted under its
     * `UpdateApprove` consent act (#1336), required ones that were already
     * granted included. Approval IS the consent act, so the record rides the
     * event the same way install's seed rides `plugin.installed`. No consent
     * decision the approval writes gets an event of its own (#1153).
     */
    public readonly grantedPermissions: readonly GrantedPermissionRecord[],
    /**
     * The decisions among those that changed a row that already stood: a
     * durable denial overturned or a risk re-stamped, in permission order
     * (#1153). A decision written where none stood, or re-written exactly as
     * it stood, is listed in `grantedPermissions` only.
     */
    public readonly changedDecisions: readonly ChangedDecisionRecord[],
    /**
     * The approval's `UpdateApprove` consent act (#1336), so the lifecycle row
     * names the act that holds what the server admin was shown. Null when an
     * update with nothing to consent to activated without approval: no act
     * was recorded.
     */
    public readonly actId: string | null,
    /**
     * What the server admin accepted, when the update activated as it was
     * staged (#1095). Null when an approval answered a staged update, whose own
     * event holds it.
     */
    public readonly accepted: AcceptedAtActivation | null,
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

export class PluginUpdateRejectedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.UpdateRejected;
  declare readonly before: PluginUpdateStagingSnapshot;
  declare readonly after: PluginUpdateStagingSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(
    before: PluginUpdateStagingSnapshot,
    after: PluginUpdateStagingSnapshot,
    /**
     * The pre-consents households and users gave to the rejected staging,
     * deleted with it (#1152), each with its consent unit and act (#1153).
     * Empty when nobody reviewed the staging. Nobody in those units did
     * anything, so the list rides the server's rejection rather than an event
     * per unit or per decision.
     */
    public readonly deletedPreConsents: readonly DeletedPreConsentRecord[],
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** The server admin's execution mode override, as its event carries it (#197). */
export type PluginExecutionModeSnapshot = Readonly<Pick<Plugin, 'id' | 'slug' | 'executionModeOverride'>>;

/**
 * A server admin set or cleared the plugin's execution mode override (#197,
 * #579). The effective mode is worked out when read and never stored, so the
 * override is the state that changed; a write that leaves it as it was emits
 * nothing.
 */
export class PluginExecutionModeChangedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.ExecutionModeChanged;
  declare readonly before: PluginExecutionModeSnapshot;
  declare readonly after: PluginExecutionModeSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(before: PluginExecutionModeSnapshot, after: PluginExecutionModeSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

type PluginLoadFailureSnapshot = Readonly<Pick<Plugin, 'id' | 'slug' | 'loadFailed' | 'loadError'>>;

/** Boot-time load failure — plugin marked failed, server continues (#59 boot flow). */
export class PluginLoadFailedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginEvent.LoadFailed;
  declare readonly before: PluginLoadFailureSnapshot;
  declare readonly after: PluginLoadFailureSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(before: PluginLoadFailureSnapshot, after: PluginLoadFailureSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * The release an activation made active, as its per-unit events name it
 * (#1153). The plugin's slug rides along because activation already holds
 * it, so the lifecycle listener records each unit's row without reading the
 * plugin row again: one activation emits an event for every switched-on unit.
 */
export interface ActivatedRelease {
  readonly manifestVersion: string;
  readonly pluginSlug: string;
}

/**
 * Activating a plugin update announced that this household unit owes consent
 * under the new manifest (#1149): a required permission its consent decisions
 * do not cover, or an optional one whose consent went stale, whether this
 * update or an earlier one first asked for it (#1153). Nothing on the unit
 * enablement changed and nothing was suspended: the household's consent
 * standing is worked out when read, so this event is the durable, notifiable
 * record that a household admin has a review pending, not a state transition.
 * Hence `before` and `after` are the same snapshot, as in
 * {@link PluginUpdateCheckCompletedEvent}.
 *
 * Shares the `plugin.re_consent_requested` routing key with
 * {@link UserPluginReconsentRequestedEvent}; listeners discriminate on
 * `instanceof` / `subject`, never on the key.
 */
export class HouseholdPluginReconsentRequestedEvent extends MutationEvent<HouseholdPlugin> {
  static readonly eventName = PluginEvent.ReconsentRequested;
  declare readonly before: HouseholdPluginSwitchSnapshot;
  declare readonly after: HouseholdPluginSwitchSnapshot;
  readonly subject = ResourceType.HouseholdPlugin;
  readonly subjectId: string;

  /** The manifest version whose activation announced the review. */
  readonly manifestVersion: string;

  readonly pluginSlug: string;

  constructor(
    unit: HouseholdPluginSwitchSnapshot,
    /** Every permission of the activated manifest this unit owes, in manifest order. */
    public readonly outstandingPermissionSlugs: readonly string[],
    release: ActivatedRelease,
    initiatedAt: Date,
  ) {
    super(unit, unit, initiatedAt);
    this.subjectId = unit.id;
    this.manifestVersion = release.manifestVersion;
    this.pluginSlug = release.pluginSlug;
  }
}

/**
 * The user-scope mirror of {@link HouseholdPluginReconsentRequestedEvent}
 * (#1149): an activation announced that this user's unit owes consent under
 * the new manifest, whichever update first asked for it (#1153). The unit
 * enablement is untouched.
 */
export class UserPluginReconsentRequestedEvent extends MutationEvent<UserPlugin> {
  static readonly eventName = PluginEvent.ReconsentRequested;
  declare readonly before: UserPluginSwitchSnapshot;
  declare readonly after: UserPluginSwitchSnapshot;
  readonly subject = ResourceType.UserPlugin;
  readonly subjectId: string;

  /** The manifest version whose activation announced the review. */
  readonly manifestVersion: string;

  readonly pluginSlug: string;

  constructor(
    unit: UserPluginSwitchSnapshot,
    /** Every permission of the activated manifest this unit owes, in manifest order. */
    public readonly outstandingPermissionSlugs: readonly string[],
    release: ActivatedRelease,
    initiatedAt: Date,
  ) {
    super(unit, unit, initiatedAt);
    this.subjectId = unit.id;
    this.manifestVersion = release.manifestVersion;
    this.pluginSlug = release.pluginSlug;
  }
}

/**
 * Activating a plugin update left this switched-on household unit owing
 * nothing (#1153): its consent decisions cover every permission the new
 * manifest requires of it and every optional one it consented to, whichever
 * update first asked for it, so it runs the new version as it stands. The
 * other outcome of the same activation is
 * {@link HouseholdPluginReconsentRequestedEvent}; a unit gets one of the two,
 * never both. Nothing on the unit enablement changed, so `before` and `after`
 * are the same snapshot.
 *
 * Shares the `plugin.updated` routing key with {@link UserPluginUpdatedEvent};
 * listeners discriminate on `instanceof` / `subject`, never on the key.
 */
export class HouseholdPluginUpdatedEvent extends MutationEvent<HouseholdPlugin> {
  static readonly eventName = PluginEvent.Updated;
  declare readonly before: HouseholdPluginSwitchSnapshot;
  declare readonly after: HouseholdPluginSwitchSnapshot;
  readonly subject = ResourceType.HouseholdPlugin;
  readonly subjectId: string;

  /** The manifest version the activation made active. */
  readonly manifestVersion: string;

  readonly pluginSlug: string;

  constructor(unit: HouseholdPluginSwitchSnapshot, release: ActivatedRelease, initiatedAt: Date) {
    super(unit, unit, initiatedAt);
    this.subjectId = unit.id;
    this.manifestVersion = release.manifestVersion;
    this.pluginSlug = release.pluginSlug;
  }
}

/**
 * The user-scope mirror of {@link HouseholdPluginUpdatedEvent} (#1153): an
 * activation left this switched-on user unit owing nothing under the new
 * manifest, whichever update first asked for a permission. The unit
 * enablement is untouched.
 */
export class UserPluginUpdatedEvent extends MutationEvent<UserPlugin> {
  static readonly eventName = PluginEvent.Updated;
  declare readonly before: UserPluginSwitchSnapshot;
  declare readonly after: UserPluginSwitchSnapshot;
  readonly subject = ResourceType.UserPlugin;
  readonly subjectId: string;

  /** The manifest version the activation made active. */
  readonly manifestVersion: string;

  readonly pluginSlug: string;

  constructor(unit: UserPluginSwitchSnapshot, release: ActivatedRelease, initiatedAt: Date) {
    super(unit, unit, initiatedAt);
    this.subjectId = unit.id;
    this.manifestVersion = release.manifestVersion;
    this.pluginSlug = release.pluginSlug;
  }
}
