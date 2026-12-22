import { i18nValidationMessage } from '@bge/i18n';
import { IsInstantWithOffset, TransformAsSent } from '@bge/shared';
import type { AnalyticsEvent, AnalyticsPropertyValue } from '@boardgamesempire/plugin-contract';
import { ApiProperty } from '@nestjs/swagger';
import { IsISO8601, IsString, Matches, MaxLength } from 'class-validator';
import { EVENT_ID_PATTERN, EVENT_NAME_PATTERN, MAX_EVENT_NAME_LENGTH } from '../analytics.constants';
import { IsAnalyticsProperties } from '../validators/is-analytics-properties';

/**
 * One analytics event of a batch (#49). Its shape is checked, not its name
 * against a catalog, so a new event in the app needs no server release.
 */
export class AnalyticsEventDto implements AnalyticsEvent {
  @ApiProperty({
    description: "The app's id for this event, the same if it is sent again: 16 to 64 letters, digits, `-` or `_`.",
    example: 'ckv9x2m4p0000qz8h3f7e1d2a',
  })
  @TransformAsSent()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @Matches(EVENT_ID_PATTERN, { message: i18nValidationMessage('validation.isAnalyticsEventId') })
  id!: string;

  @ApiProperty({
    description: 'What happened: lowercase words joined by dots, up to 64 characters.',
    example: 'collection.game_added',
  })
  @TransformAsSent()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MaxLength(MAX_EVENT_NAME_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  @Matches(EVENT_NAME_PATTERN, { message: i18nValidationMessage('validation.isAnalyticsEventName') })
  name!: string;

  @ApiProperty({
    description: 'When it happened, as an ISO 8601 time with its offset from UTC.',
    example: '2026-12-18T12:00:00Z',
    format: 'date-time',
  })
  @TransformAsSent()
  @IsISO8601({ strict: true, strictSeparator: true }, { message: i18nValidationMessage('validation.isISO8601') })
  @IsInstantWithOffset({ message: i18nValidationMessage('validation.isISO8601WithOffset') })
  occurredAt!: string;

  @ApiProperty({
    type: Object,
    description:
      'Up to 20 entries. Each name starts with a lowercase letter and holds letters and digits. Each value is a ' +
      'number, a boolean, an opaque id or an enum token in PascalCase. Free text and `unknown` are refused. Only ' +
      'the shape is checked, so a one-word name passes as a token: never send a personal detail.',
    example: { gameKind: 'BaseGame', players: 4 },
  })
  @TransformAsSent()
  @IsAnalyticsProperties({ message: i18nValidationMessage('validation.isAnalyticsProperties') })
  properties!: Record<string, AnalyticsPropertyValue>;
}
