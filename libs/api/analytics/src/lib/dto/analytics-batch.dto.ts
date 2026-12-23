import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent, TransformCutPast } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsInt,
  IsObject,
  IsString,
  Length,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  DEVICE_ID_PATTERN,
  MAX_EVENTS_PER_BATCH,
  MAX_RECIPIENT_ID_LENGTH,
  MAX_RECIPIENTS_PER_BATCH,
} from '../analytics.constants';
import { AnalyticsEventDto } from './analytics-event.dto';

/** `POST /analytics/events` (#49): the events of one device, and who the user agreed to send them to. */
export class AnalyticsBatchDto {
  @ApiProperty({ description: "The version of the app's event schema.", example: 1, minimum: 1 })
  @TransformAsSent()
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  schemaVersion!: number;

  @ApiProperty({
    type: [String],
    description:
      'The ids of the analytics recipients the user agreed to, from `GET /api/discovery/server`. An id that is ' +
      'no longer listed is not delivered to.',
    example: ['9f2b6c1e4a7d4f0f8c3b5a2e1d9c8b7a'],
  })
  @TransformAsSent()
  @TransformCutPast(MAX_RECIPIENTS_PER_BATCH)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @ArrayMaxSize(MAX_RECIPIENTS_PER_BATCH, { message: i18nValidationMessage('validation.arrayMaxSize') })
  @ArrayUnique({ message: i18nValidationMessage('validation.arrayUnique') })
  @IsString({ each: true, message: i18nValidationMessage('validation.each.isString') })
  @Length(1, MAX_RECIPIENT_ID_LENGTH, { each: true, message: i18nValidationMessage('validation.each.isLength') })
  recipients!: string[];

  @ApiProperty({
    description:
      "The app's analytics id for this device on this server, never an account id: 16 to 128 letters, digits, " +
      '`-` or `_`.',
    example: 'b1f0c2d4e6a84c0f9d3e5a7b9c1d3e5f',
  })
  @TransformAsSent()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @Matches(DEVICE_ID_PATTERN, { message: i18nValidationMessage('validation.isAnalyticsDeviceId') })
  deviceId!: string;

  // Not read as sent: that would hand back the plain objects, and nothing in
  // them would be checked.
  @ApiProperty({ type: [AnalyticsEventDto], minItems: 1, maxItems: MAX_EVENTS_PER_BATCH })
  @TransformCutPast(MAX_EVENTS_PER_BATCH)
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayNotEmpty({ message: i18nValidationMessage('validation.arrayNotEmpty') })
  @ArrayMaxSize(MAX_EVENTS_PER_BATCH, { message: i18nValidationMessage('validation.arrayMaxSize') })
  @IsObject({ each: true, message: i18nValidationMessage('validation.each.isObject') })
  @ValidateNested({ each: true, message: i18nValidationMessage('validation.each.isObject') })
  @Type(() => AnalyticsEventDto)
  events!: AnalyticsEventDto[];
}
