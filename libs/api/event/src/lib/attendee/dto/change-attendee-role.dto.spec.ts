import { SystemRole } from '@bge/database';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ASSIGNABLE_ATTENDEE_ROLES } from './add-attendee.dto';
import { ChangeAttendeeRoleDto } from './change-attendee-role.dto';

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function propertiesWithErrors(payload: Record<string, unknown>): Promise<string[]> {
  const dto = plainToInstance(ChangeAttendeeRoleDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return errors.map((error) => error.property);
}

describe('ChangeAttendeeRoleDto (#1171)', () => {
  it.each(ASSIGNABLE_ATTENDEE_ROLES)('accepts the event role %s', async (role) => {
    await expect(propertiesWithErrors({ role })).resolves.toEqual([]);
  });

  // `Owner` stored here would be `manage:all` for the attendee's whole session (#429).
  it.each([SystemRole.EventHost, SystemRole.Owner, SystemRole.HouseholdAdmin, '', null, undefined])(
    'refuses %p',
    async (role) => {
      await expect(propertiesWithErrors({ role })).resolves.toEqual(['role']);
    },
  );
});
