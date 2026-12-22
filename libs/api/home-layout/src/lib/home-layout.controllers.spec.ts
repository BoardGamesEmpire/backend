import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DefaultHomeLayoutController } from './default-home-layout.controller';
import { UserHomeLayoutController } from './user-home-layout.controller';

/** The checks a handler's single `CheckPolicies` makes, as the `can` arguments of each, when every check passes. */
function checksOf(handler: object): unknown[][] {
  const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
  const can = jest.fn().mockReturnValue(true);

  expect(handlers).toHaveLength(1);
  expect(handlers[0]({ can } as unknown as AppAbility)).toBe(true);
  return can.mock.calls;
}

/** Whether a handler's single `CheckPolicies` passes for an ability that holds only `held` on UserHomeLayout. */
function passesWith(handler: object, held: Action[]): boolean {
  const [policy] = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
  const can = (action: Action, subject: ResourceType) =>
    subject === ResourceType.UserHomeLayout && held.includes(action);

  return policy({ can } as unknown as AppAbility);
}

describe('UserHomeLayoutController policies', () => {
  it('binds PoliciesGuard to every route (#1830)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, UserHomeLayoutController)).toContain(PoliciesGuard);
  });

  it.each([
    ['getOwn', [Action.read]],
    ['replaceOwn', [Action.update, Action.read]],
    ['removeOwn', [Action.delete, Action.read]],
  ] as const)('%s requires %s on UserHomeLayout (#1830)', (method, actions) => {
    expect(checksOf(UserHomeLayoutController.prototype[method])).toEqual(
      actions.map((action) => [action, ResourceType.UserHomeLayout]),
    );
  });

  // A write answers with the layout and first reads it under the read
  // conditions, so an API key scoped to update or delete alone is refused
  // rather than answered 409 or a 204 that removed nothing (#1830).
  it.each([
    ['replaceOwn', Action.update],
    ['removeOwn', Action.delete],
  ] as const)('%s refuses an ability that holds %s without read (#1830)', (method, action) => {
    const handler = UserHomeLayoutController.prototype[method];

    expect(passesWith(handler, [action])).toBe(false);
    expect(passesWith(handler, [action, Action.read])).toBe(true);
  });
});

describe('DefaultHomeLayoutController policies', () => {
  it('lets any signed-in user read the default, with no policy (#1830)', () => {
    expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DefaultHomeLayoutController.prototype.read)).toBeUndefined();
  });

  it.each(['replace', 'remove'] as const)(
    '%s requires manage on DefaultHomeLayout, behind PoliciesGuard (#1830)',
    (method) => {
      const handler = DefaultHomeLayoutController.prototype[method];

      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(PoliciesGuard);
      expect(checksOf(handler)).toEqual([[Action.manage, ResourceType.DefaultHomeLayout]]);
    },
  );
});
