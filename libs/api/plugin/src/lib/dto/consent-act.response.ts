import type { PluginConsentAct } from '@bge/database';
import type { ConsentActKind, ConsentActResult, ServerConsentActResult } from '@bge/plugin';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PLUGIN_SECRET_STATUS_LIST_DESCRIPTION, PluginSecretStatusDto } from './plugin-secret-status.response';

/**
 * OpenAPI model for the answer to a consent act (#1150): switching a plugin
 * on, toggling one requested permission, or a review, at household or user
 * scope, and a server admin's toggle or review for the Server unit (#1336).
 * As in `consent-surface.response.ts`, the act summary `implements` the
 * runtime shape it models, so a renamed field is a compile error here.
 * `ConsentActUnitDto` describes either unit enablement, a household's or a
 * user's, so it lists every field the two rows return by hand.
 */

const CONSENT_ACT_KINDS: readonly ConsentActKind[] = ['SwitchOn', 'Toggle', 'Review'];

class ConsentActSummaryDto implements Pick<PluginConsentAct, 'id' | 'decidedAt'> {
  @ApiProperty({ description: 'The recorded consent act' })
  id!: string;

  @ApiProperty({ enum: CONSENT_ACT_KINDS, description: 'Which consent act this was' })
  kind!: ConsentActKind;

  @ApiProperty({ type: String, format: 'date-time', description: 'When the consent act was recorded' })
  decidedAt!: Date;
}

/** The unit enablement after the consent act: a household's or your own. */
class ConsentActUnitDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  pluginId!: string;

  @ApiPropertyOptional({ description: 'Present for a household unit' })
  householdId?: string;

  @ApiPropertyOptional({ description: 'Present for your own unit' })
  userId?: string;

  @ApiProperty({ description: "The unit's own switch: true when the plugin is switched on here" })
  enabled!: boolean;

  @ApiProperty({ type: 'object', additionalProperties: true, description: "The unit's settings document" })
  config!: Record<string, unknown>;

  @ApiProperty({
    type: [PluginSecretStatusDto],
    description: `${PLUGIN_SECRET_STATUS_LIST_DESCRIPTION} A household's secrets for a household unit, yours for your own (#581).`,
  })
  secrets!: PluginSecretStatusDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

export class ConsentActResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({
    description:
      'False when the answers matched what was already recorded: nothing was written, and act is null. The ' +
      'route still answers 200, so repeating a consent act is safe.',
  })
  changed!: boolean;

  @ApiProperty({
    description:
      'True when a review refuses a required permission, so the plugin is switched off here: by this consent ' +
      'act, or already, when the review repeats a refusal that left it off (changed is then false). Always ' +
      'false for a switch-on or a toggle.',
  })
  switchedOff!: boolean;

  @ApiProperty({ type: ConsentActSummaryDto, nullable: true, description: 'The recorded consent act, or null' })
  act!: ConsentActSummaryDto | null;

  @ApiProperty({ type: ConsentActUnitDto })
  unit!: ConsentActUnitDto;
}

/**
 * The answer to a server admin's toggle or review (#1336). The Server unit has
 * no unit enablement to return and a server review never switches anything
 * off, so it carries the act alone.
 */
export class ServerConsentActResponseDto {
  @ApiProperty({ description: 'Plain-language confirmation, localized' })
  message!: string;

  @ApiProperty({
    description:
      'False when the answers matched what was already recorded: nothing was written, and act is null. The ' +
      'route still answers 200, so repeating a consent act is safe.',
  })
  changed!: boolean;

  @ApiProperty({ type: ConsentActSummaryDto, nullable: true, description: 'The recorded consent act, or null' })
  act!: ConsentActSummaryDto | null;
}

/** A consent act as every route that records one answers with it. */
type ConsentActSummary = Pick<PluginConsentAct, 'id' | 'kind' | 'decidedAt'>;

/**
 * The act's summary, rather than its stored presentation, which the client
 * already showed. Every route that records a consent act answers with it
 * (#1150, #1336).
 */
export function actSummary(act: PluginConsentAct): ConsentActSummary;
export function actSummary(act: PluginConsentAct | null): ConsentActSummary | null;
export function actSummary(act: PluginConsentAct | null): ConsentActSummary | null {
  return act === null ? null : { id: act.id, kind: act.kind, decidedAt: act.decidedAt };
}

/**
 * The body every household and user consent act route answers with (#1150):
 * the act's summary rather than its stored presentation, which the client
 * already showed. The unit lists its plugin secrets' status beside its
 * settings, never a value (#581).
 */
export function consentActResponse<M>(message: M, result: ConsentActResult) {
  const { act, changed, secrets, switchedOff, unit } = result;

  return { message, changed, switchedOff, act: actSummary(act), unit: { ...unit, secrets } };
}

/** The body the server consent act routes answer with (#1336). */
export function serverConsentActResponse<M>(message: M, result: ServerConsentActResult) {
  return { message, changed: result.changed, act: actSummary(result.act) };
}
