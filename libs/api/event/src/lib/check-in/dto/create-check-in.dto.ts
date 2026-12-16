import { i18nValidationMessage } from '@bge/i18n';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

/** `POST /events/:eventId/occurrences/:occurrenceId/check-ins` (#1748). */
export class CreateCheckInDto {
  @ApiPropertyOptional({
    description:
      'The attendee to check in, by their attendee id. Leave it out to check yourself in. Naming anyone but yourself takes a host’s permission.',
  })
  @IsOptional()
  @IsString({ message: i18nValidationMessage('validation.isString') })
  @IsNotEmpty({ message: i18nValidationMessage('validation.isNotEmpty') })
  attendeeId?: string;
}
