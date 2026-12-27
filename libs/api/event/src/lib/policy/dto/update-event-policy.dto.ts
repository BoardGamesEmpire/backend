import {
  EventChatAccess,
  GameAdditionMode,
  InterestedWeight,
  OccurrenceOverrideScope,
  PlatformType,
  PlayEditing,
  VoteEligibility,
  VoteQuorumType,
  VoteThresholdType,
} from '@bge/database';
import { INT32_MAX } from '@bge/game-search';
import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';
import { CHAT_ACCESS_LEVELS_DESCRIPTION } from '../../chat/chat-access-levels';
import { MAX_PERCENT, MIN_SUPERMAJORITY_PERCENT } from '../effective-policy';

/**
 * A patch to an event's policy (#796). Each field is optional, so a patch
 * names only what it changes.
 *
 * A column that can't be null takes `ValidateIf` rather than `IsOptional`,
 * which skips `null` as well as a missing key, so `null` answers 400 naming
 * the field instead of reaching the write as a 500. A nullable column keeps
 * `IsOptional`, and `null` clears it.
 *
 * It doesn't extend `CreateEventPolicyDto`: `PartialType` would put
 * `IsOptional` back on the create's non-nullable fields. A threshold or quorum
 * value, and the event chat's two access levels, are judged by the service,
 * against the stored policy it merges the patch over.
 *
 * The event chat's switches are read as sent: implicit conversion would turn
 * the string `"false"` into `true` and leave the chat on (#1544).
 *
 * The allowed lists replace the stored one when sent, `[]` clears it, and one
 * left out stays (#1268). They are not columns, so `null` is refused for them
 * as for a column that can't be null.
 */
export class UpdateEventPolicyDto {
  // --- Invite controls ---

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowMemberInvites?: boolean;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowGuestInvites?: boolean;

  @ApiPropertyOptional({ nullable: true, description: '`null` removes the limit.', type: 'integer', format: 'int32' })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  maxAttendees?: number | null;

  // --- Participation controls ---

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  requireHostApprovalToJoin?: boolean;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  allowSpectators?: boolean;

  @ApiPropertyOptional({ nullable: true, description: '`null` removes the limit.', type: 'integer', format: 'int32' })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  maxTotalParticipants?: number | null;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  strictCapacity?: boolean;

  // --- Game controls ---

  @ApiPropertyOptional({ enum: GameAdditionMode })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(GameAdditionMode, { message: i18nValidationMessage('validation.isEnum') })
  gameAdditionMode?: GameAdditionMode;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  restrictToAttendeePool?: boolean;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  restrictToGameCategories?: boolean;

  @ApiPropertyOptional({ type: [String], description: 'Replaces the stored list. Empty means no restriction.' })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  allowedCategoryIds?: string[];

  @ApiPropertyOptional({
    enum: PlatformType,
    isArray: true,
    description: 'Replaces the stored list. Empty means no platform type restriction.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsEnum(PlatformType, { each: true, message: i18nValidationMessage('validation.each.isEnum') })
  allowedPlatformTypes?: PlatformType[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Replaces the stored list. Empty means no platform restriction. When both lists are set, a game must satisfy both.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  allowedPlatformIds?: string[];

  @ApiPropertyOptional({
    enum: OccurrenceOverrideScope,
    description:
      "How far a date's own policy may override this policy's allowed platform types, platforms and categories, " +
      'and its capacity: None, TightenOnly (only narrower) or Any (replace them, or remove them for that date). ' +
      'A change to it, or to one of those restrictions, that would leave a date past it answers 400 ' +
      '`EVENT_POLICY_OCCURRENCES_EXCEED_SCOPE`.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(OccurrenceOverrideScope, { message: i18nValidationMessage('validation.isEnum') })
  occurrenceOverrideScope?: OccurrenceOverrideScope;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Minutes. `null` permits no fillers.',
    type: 'integer',
    format: 'int32',
  })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  fillerMaxPlayTime?: number | null;

  // --- Voting controls (only meaningful when gameAdditionMode = RequiresVote) ---

  @ApiPropertyOptional({ enum: VoteThresholdType })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(VoteThresholdType, { message: i18nValidationMessage('validation.isEnum') })
  voteThresholdType?: VoteThresholdType;

  @ApiPropertyOptional({
    nullable: true,
    description:
      `Required for Supermajority (${MIN_SUPERMAJORITY_PERCENT} to ${MAX_PERCENT}) and FixedCount (e.g. 3), sent or ` +
      'already stored, by the event and by ' +
      'every date whose own threshold type relies on it.',
    type: 'integer',
    format: 'int32',
  })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  voteThresholdValue?: number | null;

  @ApiPropertyOptional({ enum: VoteQuorumType })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(VoteQuorumType, { message: i18nValidationMessage('validation.isEnum') })
  voteQuorumType?: VoteQuorumType;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Required for PercentOfAttendees and FixedCount quorum types, sent or already stored, by the event and by ' +
      'every date whose own quorum type relies on it. A PercentOfAttendees percentage is at most 100.',
    type: 'integer',
    format: 'int32',
  })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  voteQuorumValue?: number | null;

  @ApiPropertyOptional({ enum: VoteEligibility })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(VoteEligibility, { message: i18nValidationMessage('validation.isEnum') })
  voteEligibility?: VoteEligibility;

  @ApiPropertyOptional({ enum: InterestedWeight })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(InterestedWeight, { message: i18nValidationMessage('validation.isEnum') })
  interestedWeight?: InterestedWeight;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Hours a nomination stays open for votes. `null` means the host closes it.',
    type: 'integer',
    format: 'int32',
  })
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  @Max(INT32_MAX, { message: i18nValidationMessage('validation.max') })
  @IsOptional()
  votingWindowHours?: number | null;

  // --- Event chat controls ---

  @ApiPropertyOptional({
    description:
      "Whether the event chat is on. Off hides its messages from everyone but the event's hosts, co-hosts and " +
      'event moderators, and keeps them.',
  })
  @TransformAsSent()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  chatEnabled?: boolean;

  @ApiPropertyOptional({
    enum: EventChatAccess,
    description:
      'Whose RSVP lets them read the event chat. Hosts, co-hosts and event moderators always may. ' +
      CHAT_ACCESS_LEVELS_DESCRIPTION,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(EventChatAccess, { message: i18nValidationMessage('validation.isEnum') })
  chatReadAccess?: EventChatAccess;

  @ApiPropertyOptional({
    enum: EventChatAccess,
    description:
      'Whose RSVP lets them post in the event chat. Never wider than `chatReadAccess`, so narrowing reading past post ' +
      `access means sending both. ${CHAT_ACCESS_LEVELS_DESCRIPTION}`,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(EventChatAccess, { message: i18nValidationMessage('validation.isEnum') })
  chatPostAccess?: EventChatAccess;

  @ApiPropertyOptional({
    description: 'Whether spectators may post in the event chat, where their RSVP lets them.',
  })
  @TransformAsSent()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: i18nValidationMessage('validation.isBoolean') })
  chatSpectatorsMayPost?: boolean;

  // --- Plays ---

  @ApiPropertyOptional({
    enum: PlayEditing,
    description:
      'The editing level a new play at this event starts at: who may edit it. `Locked` is whoever recorded it, ' +
      'its chosen editors, the event’s hosts and organizers, and the owners and admins of the household it was ' +
      'recorded for. `Players` adds the players and game masters who accepted being on it, and `Everyone` adds ' +
      'the event’s participants. The level can be changed for each play. ' +
      'Plays already recorded keep theirs.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(PlayEditing, { message: i18nValidationMessage('validation.isEnum') })
  playEditing?: PlayEditing;
}
