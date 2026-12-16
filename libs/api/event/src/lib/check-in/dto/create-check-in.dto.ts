import { i18nValidationMessage } from '@bge/i18n';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsString, ValidateIf } from 'class-validator';

/** `POST /events/:eventId/occurrences/:occurrenceId/check-ins` (#1748). */
export class CreateCheckInDto {
  @ApiPropertyOptional({
    description:
      'The attendee to check in, by their attendee id. Leave it out to check yourself in. Naming anyone but yourself takes a host’s permission.',
  })
  // Only a property left out checks the caller in. `IsOptional` would skip a
  // `null` too, and the service would take it for one left out, so an
  // attendee named as `null` would check in the caller instead of being
  // refused (#1748).
  @ValidateIf((_, value) => value !== undefined)
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  attendeeId?: string;
}
