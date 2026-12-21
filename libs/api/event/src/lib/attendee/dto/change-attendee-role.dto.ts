import { i18nValidationMessage } from '@bge/i18n';
import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import type { AssignableAttendeeRole } from './add-attendee.dto';
import { ASSIGNABLE_ATTENDEE_ROLES } from './add-attendee.dto';

/**
 * The event role to give an attendee (#1171): any an attendee can be added
 * with, so never `EventHost`, which moves only by a transfer of hosting (#547).
 */
export class ChangeAttendeeRoleDto {
  @ApiProperty({ enum: ASSIGNABLE_ATTENDEE_ROLES })
  @IsIn(ASSIGNABLE_ATTENDEE_ROLES, { message: i18nValidationMessage('validation.isIn') })
  role!: AssignableAttendeeRole;
}
