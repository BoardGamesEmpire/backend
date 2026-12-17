import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import type { ValidationOptions } from 'class-validator';
import { IsISO8601, IsOptional, ValidateBy } from 'class-validator';

/** A time that names its offset from UTC, `Z` or `±hh:mm`, so the server's own zone never decides it. */
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Passes a date and time with its offset from UTC that `Date` reads as one
 * instant (#1552).
 *
 * Strict `IsISO8601` also passes forms `Date` can't read: week dates
 * (`2026-W51-1T12:00Z`), ordinal dates (`2026-352T12:00Z`), an hour alone
 * (`2026-12-18T12Z`), a comma before the fraction and the basic format
 * (`20261218T120000Z`). Each becomes an invalid date, which compares as never
 * past and fails at the write as a 500, so they are refused here, with a
 * message naming the form that is read.
 */
function IsInstantWithOffset(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isInstantWithOffset',
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === 'string' && HAS_OFFSET.test(value) && !Number.isNaN(Date.parse(value)),
      },
    },
    options,
  );
}

/**
 * `PUT /events/:eventId/chat/mutes/:attendeeId` (#1552): when a host mute ends.
 * The attendee is in the path and the host mute's start is the server's, so `until`
 * is the only field: the global pipe refuses any this class doesn't declare.
 */
export class MuteAttendeeDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When the host mute ends, as an ISO 8601 time with its offset from UTC, such as `2026-12-18T12:00:00Z`. ' +
      'It must still be ahead, or the answer is 400 `EVENT_CHAT_MUTE_END_PAST`. Left out or `null`, the host mute ' +
      'holds until it is lifted. Sent again for an attendee already under a host mute, it changes the end and ' +
      'keeps the start.',
  })
  @TransformAsSent()
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true }, { message: i18nValidationMessage('validation.isISO8601') })
  @IsInstantWithOffset({ message: i18nValidationMessage('validation.isISO8601WithOffset') })
  until?: string | null;
}
