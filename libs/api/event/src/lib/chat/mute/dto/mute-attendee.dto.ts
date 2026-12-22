import { i18nValidationMessage } from '@bge/i18n';
import { IsInstantWithOffset, TransformAsSent } from '@bge/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional } from 'class-validator';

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
