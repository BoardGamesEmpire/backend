import { i18nValidationMessage } from '@bge/i18n';
import { MAX_LIVE_SIGNAL_NAME_LENGTH, MAX_LIVE_TOPIC_LENGTH } from '@bge/live';
import { IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

/**
 * A client asking to follow a live topic (#1533). The answer, `topic:subscribed`
 * or a refusal on `exception`, carries the frame's correlation id, so a client
 * can tell which of its subscribes it answers.
 *
 * The live topic's length is checked as two rules, each with its own catalog
 * copy, because the catalog has no copy for a length range.
 */
export class SubscribeLiveTopicDto {
  @IsUUID(undefined, { message: i18nValidationMessage('validation.isUUID') })
  correlationId!: string;

  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MinLength(1, { message: i18nValidationMessage('validation.minLength') })
  @MaxLength(MAX_LIVE_TOPIC_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  topic!: string;
}

/**
 * A client that stops following a live topic (#1533). A valid one is never
 * answered. The correlation id is optional, so a client that tags every frame
 * isn't refused for it, and a refusal by the pipe or a guard echoes it.
 */
export class UnsubscribeLiveTopicDto {
  @IsOptional()
  @IsUUID(undefined, { message: i18nValidationMessage('validation.isUUID') })
  correlationId?: string;

  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MinLength(1, { message: i18nValidationMessage('validation.minLength') })
  @MaxLength(MAX_LIVE_TOPIC_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  topic!: string;
}

/**
 * A short-lived notice for the others following a live topic, such as that the
 * sender is typing (#1549). Only a refusal is answered, on `exception`, with the
 * frame's correlation id if it carries one.
 */
export class LiveSignalDto {
  @IsOptional()
  @IsUUID(undefined, { message: i18nValidationMessage('validation.isUUID') })
  correlationId?: string;

  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MinLength(1, { message: i18nValidationMessage('validation.minLength') })
  @MaxLength(MAX_LIVE_SIGNAL_NAME_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  name!: string;

  @IsString({ message: i18nValidationMessage('validation.isString') })
  @MinLength(1, { message: i18nValidationMessage('validation.minLength') })
  @MaxLength(MAX_LIVE_TOPIC_LENGTH, { message: i18nValidationMessage('validation.maxLength') })
  topic!: string;
}
