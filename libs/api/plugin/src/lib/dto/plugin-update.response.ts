import type { PluginConsentAct, PluginGrant, PluginProcessRole } from '@bge/database';
import {
  PLUGIN_PROCESS_ROLES,
  PluginConsentActKind,
  PluginGrantScope,
  PluginGrantStatus,
  RiskLevel,
} from '@bge/database';
import type {
  PluginUpdateReconsentHouseholdUnit,
  PluginUpdateReconsentUserUnit,
  UpdateEscalation,
  UpdateEscalationComparison,
} from '@bge/plugin';
import type { DiagnosticParams, ManifestWarning, PluginConsentScopeValue } from '@boardgamesempire/plugin-manifest';
import { ManifestWarningCode, PLUGIN_CONSENT_SCOPES } from '@boardgamesempire/plugin-manifest';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PluginInventoryDetailDto } from './plugin-inventory.response';
import { DIAGNOSTIC_MESSAGE_DESCRIPTION, DIAGNOSTIC_PARAMS_PROPERTY } from './plugin-issue.response';
import { PluginRowDto } from './plugin-write.response';
import { REGISTRY_WARNING_AFTER_WRITE_PROPERTY, RegistryWarningDto } from './registry-warning.response';

/**
 * OpenAPI models for the staged update's routes: staging one from a plugin
 * artifact, and the update approval (#1096). As in the inventory models, each
 * class that models a runtime shape `implements` it, so a field the runtime
 * gains is a compile error here instead of a field the generated client
 * cannot see.
 */

/** Keyed by every kind the runtime has, so a new kind fails to compile here until OpenAPI lists it (#1096). */
const UPDATE_ESCALATION_KIND_KEYS: Record<UpdateEscalation['kind'], true> = {
  'new-permission': true,
  'permission-promoted-to-required': true,
  'risk-escalated': true,
  'outbound-domain-added': true,
  'outbound-domain-setting-added': true,
  'consent-scope-changed': true,
  'writes-core-added': true,
  'update-check-host-changed': true,
};
const UPDATE_ESCALATION_KINDS = Object.keys(UPDATE_ESCALATION_KIND_KEYS);

/**
 * One way an update asks for more than the active version does. The runtime
 * shape is a union keyed by `kind`, so every other field is optional here and
 * present only on the kinds that carry it. Its spec fails the typecheck when a
 * kind gains a field this class does not document (#1096).
 */
export class UpdateEscalationDto {
  @ApiProperty({
    enum: UPDATE_ESCALATION_KINDS,
    enumName: 'UpdateEscalationKind',
    description:
      'What the update asks for that the active version does not. new-permission: a permission the active ' +
      'version does not request. permission-promoted-to-required: an optional permission becomes required. ' +
      'risk-escalated: a decided permission now carries a higher risk than when it was decided, listed once ' +
      'for each consent scope and earlier risk however many units decided it. ' +
      'outbound-domain-added: a domain the plugin will reach. outbound-domain-setting-added: a server ' +
      'setting that names a host the plugin will reach. consent-scope-changed: another consent ' +
      'scope now answers a permission. writes-core-added: a core model the plugin will write. ' +
      "update-check-host-changed: while the plugin's update check is on, a host the server will ask for new " +
      'releases.',
  })
  kind!: UpdateEscalation['kind'];

  @ApiPropertyOptional({ description: 'The permission slug, on the kinds about one permission' })
  slug?: string;

  @ApiPropertyOptional({
    enum: PLUGIN_CONSENT_SCOPES,
    description: 'Who consents to the permission under the update: new-permission, permission-promoted-to-required',
  })
  consentScope?: PluginConsentScopeValue;

  @ApiPropertyOptional({ description: 'new-permission: whether the update marks the permission required' })
  required?: boolean;

  @ApiPropertyOptional({
    enum: PluginGrantScope,
    enumName: 'PluginGrantScope',
    description: 'risk-escalated: the consent scope of the decision whose risk rose',
  })
  scopeType?: PluginGrantScope;

  @ApiPropertyOptional({
    enum: RiskLevel,
    enumName: 'RiskLevel',
    description: 'risk-escalated: the risk the permission carried when it was decided',
  })
  decidedRiskLevel?: RiskLevel;

  @ApiPropertyOptional({
    enum: RiskLevel,
    enumName: 'RiskLevel',
    description: 'risk-escalated: the risk the permission carries now',
  })
  currentRiskLevel?: RiskLevel;

  @ApiPropertyOptional({ description: 'outbound-domain-added: the domain, with its port when it names one' })
  domain?: string;

  @ApiPropertyOptional({
    description: 'outbound-domain-setting-added: the name of the server setting, a property of the server settings',
  })
  setting?: string;

  @ApiPropertyOptional({
    enum: PLUGIN_CONSENT_SCOPES,
    description: 'consent-scope-changed: the consent scope that answered the permission before',
  })
  from?: PluginConsentScopeValue;

  @ApiPropertyOptional({
    enum: PLUGIN_CONSENT_SCOPES,
    description: 'consent-scope-changed: the consent scope that answers it under the update',
  })
  to?: PluginConsentScopeValue;

  @ApiPropertyOptional({ description: 'writes-core-added: the core model' })
  model?: string;

  @ApiPropertyOptional({
    description: 'update-check-host-changed: the host, with its port when it names one, the update check will contact',
  })
  host?: string;
}

export class UpdateComparisonDto implements UpdateEscalationComparison {
  // Typed off the interface: the union is what the runtime serves, and the
  // DTO above documents it.
  @ApiProperty({ type: [UpdateEscalationDto] })
  escalations!: UpdateEscalationComparison['escalations'];

  @ApiProperty({
    description:
      "True when the update needed the server admin's update approval; false when it could be activated at once",
  })
  serverGating!: boolean;

  @ApiProperty({
    type: [String],
    description:
      'Required server-scope permissions a server admin has denied. They gate the update on an update approval, ' +
      'which grants them (#1336).',
  })
  deniedRequiredSlugs!: UpdateEscalationComparison['deniedRequiredSlugs'];

  @ApiProperty({ type: [String], description: 'Permission slugs each household must decide again' })
  householdReconsentSlugs!: UpdateEscalationComparison['householdReconsentSlugs'];

  @ApiProperty({
    type: [String],
    description: 'Server-scope permission slugs whose risk rose; the update approval decides them at the new risk',
  })
  serverRiskEscalatedSlugs!: UpdateEscalationComparison['serverRiskEscalatedSlugs'];

  @ApiProperty({ type: [String], description: 'Permission slugs each user must decide again' })
  userReconsentSlugs!: UpdateEscalationComparison['userReconsentSlugs'];
}

/** One server-scope decision the update approval recorded. */
export class PluginGrantRowDto implements PluginGrant {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  pluginId!: string;

  @ApiProperty({ enum: PluginGrantScope, enumName: 'PluginGrantScope' })
  scopeType!: PluginGrantScope;

  @ApiProperty({ description: 'The household or user id; empty for a server-scope decision' })
  scopeId!: string;

  @ApiProperty({ description: 'The permission decided' })
  permissionSlug!: string;

  @ApiProperty({ enum: PluginGrantStatus, enumName: 'PluginGrantStatus' })
  status!: PluginGrantStatus;

  @ApiProperty({ type: String, nullable: true, description: 'Who decided' })
  decidedById!: string | null;

  @ApiProperty({ description: 'The consent act that recorded the decision' })
  actId!: string;

  @ApiProperty({
    enum: RiskLevel,
    enumName: 'RiskLevel',
    description: "The permission's risk when it was decided",
  })
  decidedRiskLevel!: RiskLevel;

  @ApiProperty({ type: Date })
  decidedAt!: Date;

  @ApiProperty({ type: Date })
  createdAt!: Date;

  @ApiProperty({ type: Date })
  updatedAt!: Date;
}

class ReconsentHouseholdUnitDto implements PluginUpdateReconsentHouseholdUnit {
  @ApiProperty()
  householdId!: string;

  @ApiProperty({ type: [String], description: 'The permission slugs the household has not granted yet' })
  outstanding!: PluginUpdateReconsentHouseholdUnit['outstanding'];
}

class ReconsentUserUnitDto implements PluginUpdateReconsentUserUnit {
  @ApiProperty()
  userId!: string;

  @ApiProperty({ type: [String], description: 'The permission slugs the user has not granted yet' })
  outstanding!: PluginUpdateReconsentUserUnit['outstanding'];
}

/** The consent act an update approval records (#1336): its summary, not its stored presentation. */
class UpdateApproveActDto implements Pick<PluginConsentAct, 'id' | 'decidedAt'> {
  @ApiProperty({ description: 'The recorded consent act' })
  id!: string;

  @ApiProperty({ enum: [PluginConsentActKind.UpdateApprove], description: 'Which consent act this was' })
  kind!: typeof PluginConsentActKind.UpdateApprove;

  @ApiProperty({ type: String, format: 'date-time', description: 'When the consent act was recorded' })
  decidedAt!: Date;
}

/** What an update approval answers (#321, #1096). */
export class ApprovePluginUpdateResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized. It names the process role to restart.' })
  message!: string;

  @ApiProperty({ type: PluginRowDto, description: "The plugin's row, with the update activated" })
  plugin!: PluginRowDto;

  @ApiProperty({ type: UpdateComparisonDto, description: 'The comparison the update approval was decided on' })
  comparison!: UpdateComparisonDto;

  @ApiProperty({
    type: UpdateApproveActDto,
    description: "The consent act the update approval recorded: the Server unit's consent to the update",
  })
  act!: UpdateApproveActDto;

  @ApiProperty({ type: [PluginGrantRowDto], description: 'The server-scope permissions the update approval granted' })
  seededGrants!: PluginGrantRowDto[];

  @ApiProperty({
    description: 'Always true after an update approval: nothing runs the new version until a restart',
  })
  restartRequired!: boolean;

  @ApiProperty({
    enum: PLUGIN_PROCESS_ROLES,
    isArray: true,
    description: "The process roles to restart so the new version loads, once the server's settings fit it",
  })
  restartProcessRoles!: PluginProcessRole[];

  @ApiProperty({
    type: [ReconsentHouseholdUnitDto],
    description: 'Households that owe a fresh decision under the new version. They keep running meanwhile.',
  })
  reconsentHouseholdUnits!: ReconsentHouseholdUnitDto[];

  @ApiProperty({
    type: [ReconsentUserUnitDto],
    description: 'Users who owe a fresh decision under the new version. They keep running meanwhile.',
  })
  reconsentUserUnits!: ReconsentUserUnitDto[];

  @ApiProperty(REGISTRY_WARNING_AFTER_WRITE_PROPERTY)
  registryWarning?: RegistryWarningDto | null;
}

/** Author guidance from validating a plugin manifest; it never blocks (#1094, #197). */
export class ManifestWarningDto implements ManifestWarning {
  @ApiProperty({ enum: ManifestWarningCode, enumName: 'ManifestWarningCode' })
  code!: ManifestWarningCode;

  @ApiProperty({ description: 'Where in the plugin manifest' })
  path!: string;

  @ApiProperty({ description: DIAGNOSTIC_MESSAGE_DESCRIPTION })
  message!: string;

  @ApiProperty(DIAGNOSTIC_PARAMS_PROPERTY)
  params!: DiagnosticParams;
}

/** What staging an update from a plugin artifact answers, whether it was activated at once or staged (#1096). */
export class StagePluginUpdateResponseDto {
  @ApiProperty({
    description:
      'Plain-language confirmation, localized: the update is staged and waits for approval, or it is activated ' +
      "and loads when the named process role restarts, once the server's settings fit it, or the version is " +
      'already active',
  })
  message!: string;

  @ApiProperty({
    description:
      'True when the plugin now runs the plugin artifact, at once or by an earlier request; false when the ' +
      'staged update waits for an update approval',
  })
  activated!: boolean;

  @ApiProperty({
    type: PluginInventoryDetailDto,
    description:
      'The plugin as the inventory serves it. A staged update shows under pendingUpdate, with the stagingId ' +
      'an update approval or a rejection must name.',
  })
  plugin!: PluginInventoryDetailDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'For a staged update that makes the plugin a data-gateway plugin: the name its DataGateway would take, ' +
      'when another DataGateway already has it. The update approval is refused until that DataGateway is ' +
      'renamed. Null once the update is activated.',
  })
  dataGatewayNameConflict!: string | null;

  @ApiProperty({
    type: [ManifestWarningDto],
    description:
      "Author guidance from validating the update's plugin manifest; it never blocks the update. A staging " +
      'already done by an earlier request answers the same warnings, worked out again from the stored manifest; ' +
      'they are empty then only when that manifest no longer passes validation.',
  })
  warnings!: ManifestWarningDto[];

  @ApiProperty(REGISTRY_WARNING_AFTER_WRITE_PROPERTY)
  registryWarning?: RegistryWarningDto | null;
}
