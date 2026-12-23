import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { UserSettingsController } from './user-settings.controller';

/** Whether a handler's single `CheckPolicies` passes for an ability that holds only `held` on the settings. */
const passes = (method: object, held: Action[]) => {
  const [handler] = Reflect.getMetadata(CHECK_POLICIES_KEY, method) as Array<(ability: AppAbility) => boolean>;
  const can = (action: Action, subject: string) => subject === ResourceType.UserPreferences && held.includes(action);

  return handler({ can } as unknown as AppAbility);
};

describe('UserSettingsController policies', () => {
  it('is guarded by PoliciesGuard (#725)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, UserSettingsController)).toContain(PoliciesGuard);
  });

  it('reads with read alone (#725)', () => {
    expect(passes(UserSettingsController.prototype.getOwn, [Action.read])).toBe(true);
    expect(passes(UserSettingsController.prototype.getOwn, [Action.update])).toBe(false);
  });

  it('changes only with update and read, since it answers the settings (#725)', () => {
    expect(passes(UserSettingsController.prototype.updateOwn, [Action.update, Action.read])).toBe(true);
    expect(passes(UserSettingsController.prototype.updateOwn, [Action.update])).toBe(false);
    expect(passes(UserSettingsController.prototype.updateOwn, [Action.read])).toBe(false);
  });
});
