import type { PluginProcessRole, PluginUnitDormancy } from '@bge/database';
import {
  PLUGIN_PROCESS_ROLES,
  PLUGIN_UNIT_DORMANCY_CODES,
  PluginCategory,
  PluginExecutionMode,
  PluginNotRunningReason,
  PluginReleaseChannel,
  PluginScope,
  RiskLevel,
} from '@bge/database';
import type {
  ConsentOutstandingCheck,
  ConsentOutstandingKind,
  ExecutionModeReading,
  PluginConsentStandingReport,
  PluginHouseholdInventoryEntry,
  PluginInventoryDetail,
  PluginInventoryEntry,
  PluginInventoryFeature,
  PluginInventoryIdentity,
  PluginInventoryPendingUpdate,
  PluginInventoryServerUnitState,
  PluginInventoryUnitState,
  PluginNotRunning,
  PluginProvenance,
  PluginUnitInventoryEntry,
  PluginUnitStateCode,
  PluginUpdateCheckReading,
} from '@bge/plugin';
import { PLUGIN_UNIT_STATE_CODES, UPDATE_CHECK_PROBLEM_CODES } from '@bge/plugin';
import { ApiProperty } from '@nestjs/swagger';

/**
 * OpenAPI models for the installed-plugin reads (#354).
 *
 * Every class that models a runtime shape `implements` it. That is the whole
 * point of declaring these: the row shapes are defined by the inventory
 * service, and a documented shape that merely resembles the served one drifts
 * silently — a field added to the service would leave the generated client
 * blind to it, with nothing failing. With `implements`, the omission is a
 * compile error in this file.
 *
 * The one class with no `implements` is
 * {@link PluginInventoryDetailResponseDto}: it models the transport ENVELOPE
 * (`{ plugin: … }`), which the runtime never names because wrapping is the
 * controller's business.
 *
 * Modelled rather than declared unknown (`paginatedEnvelopeSchema`, which
 * households still use pending #376) because this issue OWNS the row shape:
 * there is no pre-existing entity whose partial projection we would be
 * guessing at.
 */

/**
 * The kinds, listed for OpenAPI (#1149, #1827). Keyed by the runtime union so a
 * kind added there fails to compile here until the OpenAPI list gains it.
 */
const CONSENT_OUTSTANDING_KIND_LIST: Record<ConsentOutstandingKind, true> = {
  never_asked: true,
  refused: true,
  ungrantable: true,
  risk_raised: true,
  outstanding_elsewhere: true,
};
const CONSENT_OUTSTANDING_KINDS = Object.keys(CONSENT_OUTSTANDING_KIND_LIST);

/** Where the plugin artifact came from. One shape: every plugin is installed from an artifact (#696). */
class PluginProvenanceDto implements PluginProvenance {
  // Typed off the interface so the brand carries without this lib importing
  // it; on the wire it is a plain string (#1117).
  @ApiProperty({ type: String, description: 'SHA-256 of the installed plugin artifact' })
  sha256!: PluginProvenance['sha256'];

  @ApiProperty({ type: String, nullable: true, description: 'Ingress URL; null for a manual upload' })
  url!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Registry source the artifact was discovered through' })
  registrySlug!: string | null;
}

class PendingUpdateDto implements PluginInventoryPendingUpdate {
  @ApiProperty({ description: 'The staged version awaiting consent' })
  version!: string;

  @ApiProperty({
    type: Date,
    description: 'When the update was staged — pendingSince, not updatedAt',
  })
  since!: Date;

  @ApiProperty({
    type: String,
    description:
      'The staging approve and reject must name. Reported here too, because a staging whose manifest no longer ' +
      'validates cannot be presented by GET /plugins/:slug/update/pending but can still be rejected with this id',
  })
  stagingId!: string;
}

/**
 * The identity half — everything any viewpoint may see. The unit DTOs extend
 * THIS, never {@link PluginInventoryEntryDto}, mirroring the runtime split:
 * the operational and provenance fields belong to the `read:plugin` surface
 * alone, and inheriting them into an ungated response is exactly the mistake
 * the two shapes exist to make impossible.
 */
export class PluginInventoryIdentityDto implements PluginInventoryIdentity {
  @ApiProperty()
  id!: string;

  @ApiProperty({ description: 'Manifest slug — the install identity every other plugin route addresses' })
  slug!: string;

  @ApiProperty({ enum: PluginCategory, enumName: 'PluginCategory' })
  category!: PluginCategory;

  @ApiProperty({ enum: PluginScope, enumName: 'PluginScope' })
  scope!: PluginScope;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Localized manifest displayName; null when the stored manifest could not be read',
  })
  displayName!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Localized manifest description; null as above' })
  description!: string | null;

  @ApiProperty({
    description:
      "This row's stored manifest failed re-validation, so its localized fields are absent and nothing " +
      'manifest-derived about it can be trusted. The identity fields above are still accurate — they come from ' +
      'the row, not the manifest — which is what keeps the plugin actionable (it can still be uninstalled).',
  })
  manifestUnreadable!: boolean;
}

export class ConsentOutstandingCheckDto implements ConsentOutstandingCheck {
  @ApiProperty({ description: 'The slug of the requested permission' })
  slug!: string;

  @ApiProperty({
    enum: CONSENT_OUTSTANDING_KINDS,
    enumName: 'ConsentOutstandingKind',
    description:
      'Why the consent decision confers nothing yet. These are stable codes a client can announce or rephrase. ' +
      'never_asked: no decision has been made. refused: a durable denial was recorded. ungrantable: the permission ' +
      'cannot be granted to the plugin here, whoever answers, until a server admin or a plugin update changes it. ' +
      'risk_raised: the earlier consent no longer covers the permission, whose risk has risen since. ' +
      'outstanding_elsewhere: only another ' +
      'scope can answer it, such as a server admin for a server-consented permission seen from a household or user.',
  })
  kind!: ConsentOutstandingKind;

  @ApiProperty({
    description:
      'True for a permission the plugin says it cannot work without: while such a permission is outstanding the unit ' +
      'reads review_pending and keeps running on the grants it gave, with the ability denying what was not ' +
      'granted. False for an optional permission, which switches its feature off; it holds the unit in ' +
      'review_pending only when kind is risk_raised, stale consent on an optional permission.',
  })
  required!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The manifest feature name the permission belongs to; null for a permission that covers the whole plugin',
  })
  feature!: string | null;

  @ApiProperty({
    enum: RiskLevel,
    enumName: 'RiskLevel',
    nullable: true,
    description:
      "The permission's risk today; null when a core permission is no longer in the catalog. A permission the " +
      'plugin declares is always Low.',
  })
  riskLevel!: RiskLevel | null;

  @ApiProperty({ description: 'Plain-language reason, localized, as the plugin states it' })
  reason!: string;
}

export class PluginConsentStandingDto implements PluginConsentStandingReport {
  @ApiProperty({
    type: [ConsentOutstandingCheckDto],
    description:
      'Required permissions that confer nothing yet. While any remain, the unit state is review_pending: the unit ' +
      'keeps its unit enablement and consent standing is worked out on every read, never stored (#1149). ' +
      'An optional permission whose risk has risen is listed under optionalOff, and holds the unit in review_pending too.',
  })
  outstanding!: ConsentOutstandingCheckDto[];

  @ApiProperty({
    type: [ConsentOutstandingCheckDto],
    description:
      'Optional permissions that confer nothing yet. Each switches its feature off. One of kind risk_raised, a ' +
      'granted permission whose risk has since risen, also holds the unit in review_pending, since the unit is ' +
      'asked to re-consent to it; a refused or never-chosen one does not (#1661).',
  })
  optionalOff!: ConsentOutstandingCheckDto[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When this consent unit last recorded a consent act for the plugin since its current install; null when ' +
      'it has recorded none since. A recorded cause, not a state.',
  })
  lastActAt!: Date | null;
}

/**
 * The Server unit's own standing (#1336). No `anchored` or `enabled`: the
 * Server unit has no unit enablement, and the Server switch is the entry's
 * `enabled`.
 */
class ServerUnitStateDto implements PluginInventoryServerUnitState {
  @ApiProperty({
    enum: PLUGIN_UNIT_STATE_CODES,
    enumName: 'PluginUnitStateCode',
    description:
      "The Server unit's state, a stable code a client can announce or rephrase, the same code " +
      'GET /plugins/:slug/features reports for the Server unit. off: the Server switch is off, or the plugin is ' +
      'uninstalled; while the Server switch is off the unit reads off, even when the stored manifest cannot be ' +
      'read. on: running with every server-scope permission the plugin asks for. review_pending: running ' +
      'on what was agreed while required server-scope permissions are outstanding, or an optional one the server ' +
      'granted has a risk that rose, see consent; a server admin answers them with a review, and can also ' +
      'refuse the optional one with a toggle. needs_configuration: switched on, but the server settings do not ' +
      'fit the active schema, or a required server secret is not set; a server admin saving settings that fit it, or the missing ' +
      'secret, heals it. unavailable: switched on, but ' +
      'the stored manifest cannot be read or its settings schema cannot be used. Worked out on every read, never ' +
      'stored.',
  })
  state!: PluginUnitStateCode;

  @ApiProperty({
    enum: PLUGIN_UNIT_DORMANCY_CODES,
    enumName: 'PluginUnitDormancy',
    nullable: true,
    description:
      'What keeps the Server unit from running apart from the Server switch. unavailable: the stored manifest ' +
      'cannot be read (manifestUnreadable true), or its settings schema cannot be used. needs_configuration: the ' +
      'server settings do not fit the active schema, or a required server secret is not set; a server admin ' +
      'saving settings that fit it, or the missing secret, heals it, and until then every household and user ' +
      'unit reads unavailable too. null: nothing stands in the way, and for ' +
      'an uninstalled plugin. Present whether or not the plugin is switched on. Worked out on every read, never ' +
      'stored.',
  })
  dormancy!: PluginUnitDormancy | null;

  @ApiProperty({
    type: PluginConsentStandingDto,
    description:
      "What the server still owes the plugin for the manifest's server-scope requested permissions, worked out " +
      'from its consent decisions and the active manifest. outstanding and optionalOff are empty when the stored ' +
      'manifest cannot be read, and for an uninstalled plugin; lastActAt is still reported then (#1153).',
  })
  consent!: PluginConsentStandingDto;
}

/** Where the plugin runs, worked out on every read (#197). */
export class ExecutionModeReadingDto implements ExecutionModeReading {
  @ApiProperty({
    enum: PluginExecutionMode,
    enumName: 'PluginExecutionMode',
    description:
      "The mode the server runs the plugin in: a server admin's override when one is set, else in its own " +
      'process where its plugin category can run there, else in-process',
  })
  effective!: PluginExecutionMode;

  @ApiProperty({
    enum: PluginExecutionMode,
    enumName: 'PluginExecutionMode',
    nullable: true,
    description: "A server admin's override; null when none is set",
  })
  override!: PluginExecutionMode | null;

  @ApiProperty({
    enum: PluginExecutionMode,
    enumName: 'PluginExecutionMode',
    nullable: true,
    description:
      "The plugin author's request from the manifest, reported and never obeyed; null when the manifest makes " +
      "none or can't be read",
  })
  requested!: PluginExecutionMode | null;
}

/** A process role that loads the plugin but is not running it (#197). */
class PluginNotRunningDto implements PluginNotRunning {
  @ApiProperty({ enum: PLUGIN_PROCESS_ROLES, description: 'The process role that is not running the plugin' })
  processRole!: PluginProcessRole;

  @ApiProperty({
    enum: PluginNotRunningReason,
    enumName: 'PluginNotRunningReason',
    description: 'Why that process role is not running it',
  })
  reason!: PluginNotRunningReason;

  @ApiProperty({
    description: 'Stable code for the reason, for a client to announce or rephrase',
    example: 'PLUGIN_NOT_RUNNING_SEPARATE_PROCESS_UNAVAILABLE',
  })
  code!: string;

  // Typed off the interface: the runtime hands a deferred translation, and the
  // response carries it as text in the request's locale.
  @ApiProperty({ type: String, description: 'What is wrong and what fixes it, in plain language' })
  message!: PluginNotRunning['message'];
}

type UpdateCheckAdvisory = PluginUpdateCheckReading['advisories'][number];
type UpdateCheckAvailable = NonNullable<PluginUpdateCheckReading['available']>;
type UpdateCheckProblem = PluginUpdateCheckReading['problems'][number];

class UpdateCheckProblemDto implements UpdateCheckProblem {
  @ApiProperty({ enum: UPDATE_CHECK_PROBLEM_CODES, description: 'Stable code, for a client to announce or rephrase' })
  code!: UpdateCheckProblem['code'];

  // Typed off the interface, as the not-running message is: the response carries
  // it as text in the request's locale.
  @ApiProperty({ type: String, description: 'What happened and what a server admin can do, in plain language' })
  message!: UpdateCheckProblem['message'];
}

class AvailableReleaseDto implements UpdateCheckAvailable {
  @ApiProperty({ description: 'The release’s version, newer than the plugin’s' })
  version!: string;

  @ApiProperty({ enum: PluginReleaseChannel, enumName: 'PluginReleaseChannel' })
  channel!: PluginReleaseChannel;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The registry source that lists it; null when the plugin’s author gave it',
  })
  registrySlug!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The plugin artifact link a plugin’s author gave. The plugin reads show it without its query and fragment, ' +
      'where a token can sit; "check now" answers it whole, to post. Null when registrySlug is set: post that ' +
      'release as the registry’s entry, since posting a link detaches the plugin from its registry',
  })
  url!: string | null;

  @ApiProperty({ description: 'The SHA-256 the release’s plugin artifact must have' })
  sha256!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What the release says changed, as its author or registry wrote it',
  })
  releaseNotes!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The release’s security advisory, when it fixes a security problem',
  })
  securityAdvisory!: string | null;
}

class AdvisedReleaseDto implements UpdateCheckAdvisory {
  @ApiProperty({ description: 'The version of the release that says it, newer than the plugin’s' })
  version!: string;

  @ApiProperty({ enum: PluginReleaseChannel, enumName: 'PluginReleaseChannel' })
  channel!: PluginReleaseChannel;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The registry source that lists it; null when the plugin’s author gave it',
  })
  registrySlug!: string | null;

  @ApiProperty({ description: 'What the release says about the security problem it fixes' })
  securityAdvisory!: string;
}

/** A plugin's update check, as the server reads and "check now" report it (#1099). */
export class PluginUpdateCheckReadingDto implements PluginUpdateCheckReading {
  @ApiProperty({ description: 'Whether the server asks for newer releases on a schedule. Off by default' })
  enabled!: boolean;

  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description: 'Release channels the plugin accepts on top of the set that applies to it',
  })
  extraReleaseChannels!: PluginReleaseChannel[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The host the manifest names for its author’s update address; null when it names none',
  })
  authorHost!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When the last check ran. Null when none has, when the last one failed before it could save an answer, or ' +
      'when the server would no longer install the release it found, because a release channel, the registry or the server’s version changed: check again',
  })
  lastCheckedAt!: Date | null;

  @ApiProperty({
    type: [UpdateCheckProblemDto],
    description:
      'What kept the last check from asking a source. Empty when every source answered; while any remain, a missing ' +
      'available release does not mean the plugin is up to date',
  })
  problems!: UpdateCheckProblemDto[];

  @ApiProperty({
    type: AvailableReleaseDto,
    nullable: true,
    description:
      'The newest release the last check found, while it is still newer than the plugin’s version and the server ' +
      'would install it',
  })
  available!: AvailableReleaseDto | null;

  @ApiProperty({
    type: [AdvisedReleaseDto],
    description:
      'Every release the last check found that says it fixes a security problem and that the server would ' +
      'install, newest first. It can list one the available release is newer than, which that release may not fix',
  })
  advisories!: AdvisedReleaseDto[];
}

/** The server viewpoint (`read:plugin`): identity plus the operational picture. */
export class PluginInventoryEntryDto extends PluginInventoryIdentityDto implements PluginInventoryEntry {
  @ApiProperty({ description: 'Currently ACTIVE manifest version' })
  version!: string;

  @ApiProperty({ description: "The Server switch; each unit's own switch sits beneath it" })
  enabled!: boolean;

  @ApiProperty({ type: ExecutionModeReadingDto, description: 'Where the plugin runs (#197)' })
  executionMode!: ExecutionModeReadingDto;

  @ApiProperty({
    type: [PluginNotRunningDto],
    description:
      'The process roles that load this plugin but are not running it although it is switched on, and why. ' +
      'Listed only while the plugin is switched on and its effective execution mode is a separate process; ' +
      'empty otherwise, since every reason so far is about running it there',
  })
  notRunning!: PluginNotRunningDto[];

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'Set only for an uninstalled plugin, listed only when includeUninstalled is requested',
  })
  uninstalledAt!: Date | null;

  @ApiProperty({
    description:
      'True when the server has recorded a change, such as a new active version or a plugin switched on while ' +
      'not loaded, that it will act on only after its next restart',
  })
  restartRequired!: boolean;

  @ApiProperty({
    enum: PLUGIN_PROCESS_ROLES,
    isArray: true,
    description:
      'The process roles to restart so the server runs what it has recorded. Empty unless a restart is required',
  })
  restartProcessRoles!: PluginProcessRole[];

  @ApiProperty()
  installedAt!: Date;

  @ApiProperty({ type: PluginProvenanceDto })
  provenance!: PluginProvenanceDto;

  @ApiProperty({ type: PendingUpdateDto, nullable: true, description: 'Null when no update is staged' })
  pendingUpdate!: PendingUpdateDto | null;

  @ApiProperty({
    type: PluginUpdateCheckReadingDto,
    description: 'The update check’s settings and what the last check found (#1099)',
  })
  updateCheck!: PluginUpdateCheckReadingDto;

  @ApiProperty({
    type: ServerUnitStateDto,
    description: "The Server unit's state, dormancy and consent standing, worked out on every read (#1336)",
  })
  unit!: ServerUnitStateDto;
}

class UnitStateDto implements PluginInventoryUnitState {
  @ApiProperty({
    description:
      'Whether a unit enablement exists at all. False is common and distinct from enabled=false: a user who has ' +
      'consented to nothing is unanchored on every plugin.',
  })
  anchored!: boolean;

  @ApiProperty()
  enabled!: boolean;

  @ApiProperty({
    enum: PLUGIN_UNIT_STATE_CODES,
    enumName: 'PluginUnitStateCode',
    description:
      'The unit state, a stable code a client can announce or rephrase. off: no unit enablement, or it is switched ' +
      'off. on: running with everything the plugin asks for. review_pending: running on what was agreed while ' +
      'required permissions are outstanding, or an optional permission the unit granted has a risk that rose, see ' +
      'consent. A unit can read review_pending with an outstanding list of only outstanding_elsewhere entries, a ' +
      'server-scope permission a server admin must answer; a client renders that as waiting on the server ' +
      'admin, not as a prompt the household or user can accept. The same goes for ungrantable entries, which a ' +
      'server admin or a plugin update must fix. ' +
      "needs_configuration: switched on, but the unit's settings do not fit the active schema, or one of its " +
      'required plugin secrets is not set; supplying settings that fit, or the missing secret, heals it. ' +
      'unavailable: switched on, but the server cannot run it for this unit, because the ' +
      'server switch is off (serverEnabled false) or dormancy is unavailable; only a server admin restores it. ' +
      'Worked out on every read, never stored.',
  })
  state!: PluginUnitStateCode;

  @ApiProperty({
    enum: PLUGIN_UNIT_DORMANCY_CODES,
    enumName: 'PluginUnitDormancy',
    nullable: true,
    description:
      'What keeps the unit from running apart from the two switches, its own and the Server switch. It is ' +
      'present whether or not the unit is switched on, so a client can say what switching it on would meet. ' +
      'It leaves one refusal out: the first switch-on of a plugin whose manifest requires household or user ' +
      'settings must bring a document, even where an empty one fits the schema, and is refused with ' +
      'PLUGIN_UNIT_CONFIG_REQUIRED and documentRequired true when it brings none. ' +
      'unavailable: the server cannot run it for this unit, because the stored manifest cannot be read ' +
      "(manifestUnreadable true), this version has no surface at the unit's scope, its settings schema " +
      'cannot be used, or the server settings do not fit the active schema or a required server secret is not ' +
      'set; only a server admin restores it, and a switch-on meanwhile is refused ' +
      '(PLUGIN_SERVER_SETTINGS_REQUIRED for the server settings and secrets). ' +
      "needs_configuration: the unit's settings do not fit the active schema, or one of its required plugin " +
      'secrets is not set; supplying settings that fit, or the missing secret, heals it. null: nothing stands ' +
      'in the way. Worked out on every read, never stored.',
  })
  dormancy!: PluginUnitDormancy | null;

  @ApiProperty({
    type: PluginConsentStandingDto,
    description: 'What the unit still owes the plugin, worked out from its grants and the active manifest',
  })
  consent!: PluginConsentStandingDto;
}

export class PluginUnitInventoryEntryDto extends PluginInventoryIdentityDto implements PluginUnitInventoryEntry {
  @ApiProperty({
    description:
      'The server switch, under which your own enablement layers. Enabling a unit while the server has the ' +
      'plugin off does nothing, so this is what lets a screen explain the silence. Named apart from unit.enabled ' +
      'so the two switches cannot be misread for each other.',
  })
  serverEnabled!: boolean;

  @ApiProperty({ type: UnitStateDto })
  unit!: UnitStateDto;
}

/** The household list shares the unit shape; a switched-on unit enablement that serves nothing reads `unavailable` or `needs_configuration` (#1149). */
export class PluginHouseholdInventoryEntryDto
  extends PluginUnitInventoryEntryDto
  implements PluginHouseholdInventoryEntry {}

class InventoryFeatureDto implements PluginInventoryFeature {
  @ApiProperty({ description: 'Manifest features[].name — the stable identifier' })
  name!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty()
  description!: string;
}

export class PluginInventoryDetailDto extends PluginInventoryEntryDto implements PluginInventoryDetail {
  @ApiProperty({
    type: [InventoryFeatureDto],
    description:
      'Localized manifest features. Empty when none are declared — never because the manifest was unreadable, which is a 500 on this route.',
  })
  features!: InventoryFeatureDto[];
}

/**
 * The single-plugin read's actual body. The handler emits `{ plugin: … }`, so
 * documenting the entry as the whole response would send a generated client
 * looking for `slug` at the top level. Same wrapper convention as
 * `GameCollectionResponseDto`.
 */
export class PluginInventoryDetailResponseDto {
  @ApiProperty({ type: PluginInventoryDetailDto })
  plugin!: PluginInventoryDetailDto;
}
