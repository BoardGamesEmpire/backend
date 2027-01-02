import { RiskLevel } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import type {
  PluginArtifactCheckPresentation,
  PluginUpdateAssessment,
  PluginUpdateChanges,
  PluginUpdateDeclaresDiff,
  PluginUpdateStagingRefusal,
  StaticAnalysisFinding,
  UpdateEscalationComparison,
} from '@bge/plugin';
import { PLUGIN_UPDATE_STAGING_REFUSALS } from '@bge/plugin';
import type { AdvisoryFailure, AdvisoryFinding, AdvisoryOutcome } from '@boardgamesempire/plugin-analysis';
import { ADVISORY_SEVERITIES } from '@boardgamesempire/plugin-analysis';
import type { PluginExecutionModeValue, ResolvedLocalizedString } from '@boardgamesempire/plugin-manifest';
import {
  PLUGIN_CATEGORIES,
  PLUGIN_CONSENT_SCOPES,
  PLUGIN_EXECUTION_MODES,
  PLUGIN_SCOPES,
} from '@boardgamesempire/plugin-manifest';
import { ApiProperty } from '@nestjs/swagger';
import { ADVISORY_CHECK_CODES, ADVISORY_FAILURES } from '../advisory-check.presentation';
import { ExecutionModeReadingDto, PluginInventoryDetailResponseDto } from './plugin-inventory.response';
import { ManifestWarningDto, UpdateEscalationDto } from './plugin-update.response';
import {
  REGISTRY_WARNING_AFTER_WRITE_PROPERTY,
  REGISTRY_WARNING_PROPERTY,
  RegistryWarningDto,
} from './registry-warning.response';

/**
 * OpenAPI models for the install ingress's artifact read (#1094). Each class
 * that models a runtime shape `implements` it, so a field the runtime adds is
 * a compile error here instead of a field the generated client cannot see.
 */

class ArtifactRowDto {
  @ApiProperty({ description: 'SHA-256 of the plugin artifact, lowercase. Install it by naming this.' })
  sha256!: string;

  @ApiProperty({ description: 'Slug of the plugin the artifact carries' })
  slug!: string;

  @ApiProperty({ description: 'Version of the plugin the artifact carries' })
  version!: string;

  @ApiProperty({ description: 'Size of the archive as received, in bytes' })
  compressedBytes!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The link it was downloaded from, without its query; null for an upload',
  })
  url!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The registry source it was discovered through' })
  registrySlug!: string | null;

  @ApiProperty({
    type: Date,
    description:
      'When the plugin artifact is thrown away if nobody has installed it: 7 days after it was posted or last read for an install',
  })
  expiresAt!: Date;
}

class ArtifactFeatureDto {
  @ApiProperty()
  name!: string;

  @ApiProperty({ description: 'Localized for the request' })
  displayName!: string;

  @ApiProperty({ description: 'Localized for the request' })
  description!: string;
}

class ArtifactOutboundDomainSettingDto {
  @ApiProperty({ description: 'The name of the setting, a property of the server settings' })
  setting!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "The setting's title from the server settings schema, as the author wrote it; null when it has none",
  })
  title!: string | null;
}

class ArtifactManifestDto {
  @ApiProperty()
  slug!: string;

  @ApiProperty()
  version!: string;

  @ApiProperty({ description: 'Localized for the request' })
  displayName!: string;

  @ApiProperty({ description: 'Localized for the request' })
  description!: string;

  @ApiProperty({ enum: PLUGIN_CATEGORIES })
  category!: string;

  @ApiProperty({ enum: PLUGIN_SCOPES })
  scope!: string;

  @ApiProperty({ description: 'The BGE versions the plugin says it works with, as a semver range' })
  bgeCompat!: string;

  @ApiProperty({
    enum: PLUGIN_EXECUTION_MODES,
    nullable: true,
    description:
      "The execution mode the manifest asks for, in the manifest's own words; null when it names none. The " +
      'server decides where the plugin runs: see the top-level `executionMode`',
  })
  executionMode!: PluginExecutionModeValue | null;

  @ApiProperty({
    type: [String],
    description:
      'The domains the plugin manifest names itself, each with its port when it is held to that one; without a port ' +
      'the plugin may use 80 and 443. The plugin also reaches the hosts of outboundDomainSettings',
  })
  outboundDomains!: string[];

  @ApiProperty({
    type: [ArtifactOutboundDomainSettingDto],
    description:
      'The server settings the plugin takes hosts from. It may reach whatever host a server admin enters there, and ' +
      'nothing through a setting left empty',
  })
  outboundDomainSettings!: ArtifactOutboundDomainSettingDto[];

  @ApiProperty({ type: [ArtifactFeatureDto] })
  features!: ArtifactFeatureDto[];
}

class ResolvedTextDto implements ResolvedLocalizedString {
  @ApiProperty()
  value!: string;

  @ApiProperty({ description: 'The locale the text was served from' })
  locale!: string;

  @ApiProperty({ description: 'True when the request locale had no text and another was served' })
  usedFallback!: boolean;
}

export class PluginArtifactCheckDto implements PluginArtifactCheckPresentation {
  @ApiProperty({ description: 'The permission slug the plugin asks for' })
  slug!: string;

  @ApiProperty({ enum: ['core', 'plugin'] })
  origin!: PluginArtifactCheckPresentation['origin'];

  @ApiProperty()
  required!: boolean;

  @ApiProperty({ enum: PLUGIN_CONSENT_SCOPES })
  consentScope!: PluginArtifactCheckPresentation['consentScope'];

  @ApiProperty({ type: String, nullable: true, description: 'The feature this permission belongs to' })
  feature!: string | null;

  @ApiProperty({ enum: RiskLevel, enumName: 'RiskLevel', nullable: true })
  riskLevel!: RiskLevel | null;

  @ApiProperty({ type: ResolvedTextDto, description: "The author's reason, localized for the request" })
  reason!: ResolvedTextDto;
}

// Keyed by every kind the runtime has, so a new kind fails to compile here.
const FINDING_KIND_KEYS = {
  'esm-import': true,
  'dynamic-import': true,
  'cjs-require': true,
  'declared-dependency': true,
  'lockfile-package': true,
  'non-literal-import': true,
  'non-literal-require': true,
  'read-failure': true,
  'parse-failure': true,
} satisfies Record<StaticAnalysisFinding['kind'], true>;

const FINDING_KINDS = Object.keys(FINDING_KIND_KEYS);

class AnalysisFindingDto implements StaticAnalysisFinding {
  @ApiProperty({ type: String, description: 'Path inside the plugin artifact' })
  file!: StaticAnalysisFinding['file'];

  @ApiProperty({ type: String, enum: FINDING_KINDS })
  kind!: StaticAnalysisFinding['kind'];

  @ApiProperty({ type: String, nullable: true })
  specifier!: string | null;

  @ApiProperty({ enum: ['forbidden', 'warning'] })
  severity!: StaticAnalysisFinding['severity'];

  @ApiProperty({ enum: ['default', 'deep'] })
  scanScope!: StaticAnalysisFinding['scanScope'];
}

class ArtifactAnalysisDto {
  @ApiProperty({ type: [AnalysisFindingDto] })
  findings!: AnalysisFindingDto[];

  @ApiProperty({ description: 'True when advisory findings were left out at the cap; gating findings never are' })
  truncated!: boolean;

  @ApiProperty()
  scannedFileCount!: number;
}

class AdvisoryFindingDto implements AdvisoryFinding {
  @ApiProperty({ description: 'The https link to the advisory' })
  advisoryUrl!: string;

  @ApiProperty({ description: 'The name the package is published under, which is the name to retype' })
  packageName!: string;

  @ApiProperty({ enum: ADVISORY_SEVERITIES })
  severity!: AdvisoryFinding['severity'];

  @ApiProperty({ description: "The advisory's title, as npm words it" })
  title!: string;

  @ApiProperty({ description: 'The locked version the advisory affects' })
  version!: string;
}

// Keyed by every outcome there is, so a new one fails to compile here.
const ADVISORY_OUTCOME_KEYS = {
  Checked: true,
  NoLockfile: true,
  NothingToCheck: true,
  Failed: true,
} satisfies Record<AdvisoryOutcome, true>;

/**
 * The advisory check of the plugin artifact's locked dependencies (#1095): the
 * last one run, and what installing or staging the artifact needs confirmed.
 */
export class PluginArtifactAdvisoryCheckDto {
  @ApiProperty({
    enum: Object.keys(ADVISORY_OUTCOME_KEYS),
    description:
      'Checked: npm was asked and answered. NoLockfile: the artifact has no package-lock.json. NothingToCheck: ' +
      'its lockfile lists no dependency to send. Failed: the dependencies could not be checked.',
  })
  outcome!: AdvisoryOutcome;

  @ApiProperty({ enum: ADVISORY_CHECK_CODES, description: 'The stable code of what the check came to' })
  code!: string;

  // The runtime value is a deferred translation, and the response carries it as
  // text in the request's locale.
  @ApiProperty({ type: String, description: 'What the check came to, in plain language' })
  message!: I18nMessage;

  @ApiProperty({
    type: String,
    enum: ADVISORY_FAILURES,
    nullable: true,
    description: 'Why the check failed; null unless the outcome is Failed',
  })
  failure!: AdvisoryFailure | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'The status npm answered with, when the check failed on it; null otherwise',
  })
  upstreamStatus!: number | null;

  @ApiProperty({ type: Date, description: 'When the check ran' })
  checkedAt!: Date;

  @ApiProperty({
    type: [AdvisoryFindingDto],
    nullable: true,
    description: 'What npm lists for the locked versions: empty when it lists nothing, null when it was not consulted',
  })
  findings!: AdvisoryFindingDto[] | null;

  @ApiProperty({
    type: [String],
    description:
      'The packages with a High or Critical advisory, to retype as `acknowledgeAdvisoryPackages` when ' +
      'installing or staging',
  })
  packagesToReenter!: string[];

  @ApiProperty({
    description:
      'True when the check failed: installing or staging then needs `confirmAdvisorySkip: true`, or a check ' +
      'that does not fail',
  })
  skipConfirmationRequired!: boolean;
}

class InstalledPluginDto {
  @ApiProperty({
    enum: ['none', 'installed', 'uninstalled'],
    description: 'Whether a plugin with the artifact’s slug is installed, was uninstalled, or has never been installed',
  })
  state!: 'none' | 'installed' | 'uninstalled';

  @ApiProperty({ type: String, nullable: true, description: 'That plugin’s version; null when there is none' })
  version!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The plugin registry the installed version came from, or the last version of an uninstalled plugin. Null ' +
      'when it came from none, as for a link or an upload, when the plugin has never been installed, or when the ' +
      'caller may not manage that plugin',
  })
  registrySlug!: string | null;

  @ApiProperty({
    description:
      'True when the installed version came from a plugin registry and the plugin artifact did not come from ' +
      'the same one: it came from another registry, a link or an upload. For an uninstalled plugin, its last ' +
      'version is compared. A notice: nothing has to be confirmed. ' +
      'False when the installed version came from no registry, or when the caller may not manage that plugin',
  })
  registryChanged!: boolean;
}

class ArtifactUpdateDeclaresDto implements PluginUpdateDeclaresDiff {
  @ApiProperty({ type: [String], description: 'Plugin-namespaced permissions the update would declare' })
  added!: string[];

  @ApiProperty({
    type: [String],
    description: 'Plugin-namespaced permissions the update would stop declaring, and whose decisions it would delete',
  })
  removed!: string[];
}

/**
 * What staging the plugin artifact as an update would change. The comparison's
 * three parts sit beside the rest, spelled as `GET /plugins/:slug/update/pending`
 * spells them (#1096).
 */
class ArtifactUpdateChangesDto
  implements
    Omit<PluginUpdateChanges, 'comparison'>,
    Pick<UpdateEscalationComparison, 'escalations' | 'serverGating' | 'deniedRequiredSlugs'>
{
  @ApiProperty({
    description:
      'True when nothing needs an update approval: staging would activate the update at once, unless a server ' +
      'admin denies a permission it requires first, which stages it for approval instead',
  })
  activatesAtOnce!: boolean;

  // Typed off the runtime union, which UpdateEscalationDto documents.
  @ApiProperty({ type: [UpdateEscalationDto] })
  escalations!: UpdateEscalationComparison['escalations'];

  @ApiProperty({ description: "True when the update needs the server admin's update approval" })
  serverGating!: boolean;

  @ApiProperty({
    type: [String],
    description:
      'Required server-scope permissions a server admin has denied. They gate the update on an update approval, ' +
      'which grants them (#1336).',
  })
  deniedRequiredSlugs!: string[];

  @ApiProperty({ type: ArtifactUpdateDeclaresDto })
  declares!: ArtifactUpdateDeclaresDto;

  @ApiProperty({
    type: [String],
    description: 'Permissions the update stops requesting, whose decisions activating it deletes at every scope',
  })
  noLongerRequested!: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'For an update that makes the plugin a data-gateway plugin: the name its DataGateway would take, when ' +
      'another DataGateway already has it',
  })
  dataGatewayNameConflict!: string | null;
}

class ArtifactUpdateDto implements Omit<PluginUpdateAssessment, 'changes'> {
  @ApiProperty({ description: 'The version the installed plugin runs' })
  activeVersion!: string;

  @ApiProperty({
    enum: PLUGIN_UPDATE_STAGING_REFUSALS,
    nullable: true,
    description:
      'Why staging the plugin artifact as an update would stage nothing as things stand; null when it would ' +
      'stage it. active_version: it carries the version the plugin runs. staged_update_waiting: the plugin ' +
      'already has a staged update, which an update approval or a rejection must answer first. For these two, ' +
      'when this is the very plugin artifact the plugin runs or has staged, staging it answers 200 with what is ' +
      'recorded and changes nothing; for any other plugin artifact staging answers 409. ' +
      "active_manifest_unreadable: the plugin's stored active manifest cannot be read. data_gateway_name_taken: " +
      'the update would be activated at once, and another DataGateway already has the name its DataGateway would ' +
      'take. execution_mode_override_unsupported: a server admin chose to run the plugin in its own process, and ' +
      "the update moves it to a category that can't run that way; staging answers 409 until the choice is cleared.",
  })
  refusal!: PluginUpdateStagingRefusal | null;

  @ApiProperty({
    type: ArtifactUpdateChangesDto,
    nullable: true,
    description:
      'Null when nothing can be compared: the plugin artifact carries the version the plugin runs, or the ' +
      "plugin's stored active manifest cannot be read",
  })
  changes!: ArtifactUpdateChangesDto | null;
}

/**
 * What posting a plugin artifact, and reading it back, answer: the artifact,
 * what its manifest says, what the advisory check found, and everything
 * installing it would ask the server admin to confirm. Every localized field is resolved for the request.
 */
export class PluginArtifactResponseDto {
  @ApiProperty({ type: ArtifactRowDto })
  artifact!: ArtifactRowDto;

  @ApiProperty({ type: ArtifactManifestDto })
  manifest!: ArtifactManifestDto;

  @ApiProperty({
    type: ExecutionModeReadingDto,
    description:
      'Where the plugin will run once installed or updated, as the inventory reports it. For an update, a ' +
      "server admin's override on the installed plugin comes first, since an update keeps it; `override` is null " +
      'for a fresh install or a reinstall, and whenever `update` is null.',
  })
  executionMode!: ExecutionModeReadingDto;

  @ApiProperty({
    type: [PluginArtifactCheckDto],
    description: 'Every permission the plugin asks for, in manifest order',
  })
  checks!: PluginArtifactCheckDto[];

  @ApiProperty({
    description:
      'The one locale this server rendered the read in, a tag it supports. Send it back as `locale` when ' +
      "installing, so the install's consent act records the text that was read. Not a list: a reason reports its " +
      "own `locale`, the key of the plugin's text it came from, which falls back when the plugin has none in this one.",
  })
  locale!: string;

  @ApiProperty({
    type: [String],
    description:
      'Critical permission slugs to re-enter as `confirmCriticalSlugs` when installing. They apply to an install ' +
      'only: an update asks for its Critical permissions at the update approval.',
  })
  criticalSlugsToReenter!: string[];

  @ApiProperty({
    type: [String],
    description: 'Forbidden imports to re-enter as `acknowledgeForbiddenImports` when installing',
  })
  forbiddenImportsToAccept!: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "For a data-gateway plugin: the name its DataGateway would take, from the plugin's display name in the " +
      'server default locale, when another DataGateway already has it. Installing is refused until that ' +
      "DataGateway is renamed. Deleting it doesn't free the name, and a deleted DataGateway can't be renamed. " +
      'Null when the install would not create a DataGateway under a taken name: for a plugin of another ' +
      'category, for a plugin already installed, and for a reinstall of a plugin that already has its DataGateway',
  })
  dataGatewayNameConflict!: string | null;

  @ApiProperty({ type: ArtifactAnalysisDto })
  analysis!: ArtifactAnalysisDto;

  @ApiProperty({
    type: [ManifestWarningDto],
    description: 'Author guidance from manifest validation; it never blocks an install',
  })
  warnings!: ManifestWarningDto[];

  @ApiProperty({ type: PluginArtifactAdvisoryCheckDto })
  advisoryCheck!: PluginArtifactAdvisoryCheckDto;

  @ApiProperty({ type: InstalledPluginDto })
  installedPlugin!: InstalledPluginDto;

  @ApiProperty(REGISTRY_WARNING_PROPERTY)
  registryWarning!: RegistryWarningDto | null;

  @ApiProperty({
    type: ArtifactUpdateDto,
    nullable: true,
    description:
      'What staging the plugin artifact as an update of the installed plugin with its slug would do. Null when ' +
      'no living plugin has the slug (none was installed, or it was uninstalled), or when the caller may not ' +
      'manage that plugin, as for an API key whose scope names another plugin.',
  })
  update!: ArtifactUpdateDto | null;
}

/** What installing a posted plugin artifact answers (#1094): the plugin, and any warning about its registry (#1101). */
export class InstallPluginResponseDto extends PluginInventoryDetailResponseDto {
  @ApiProperty(REGISTRY_WARNING_AFTER_WRITE_PROPERTY)
  registryWarning?: RegistryWarningDto | null;
}
