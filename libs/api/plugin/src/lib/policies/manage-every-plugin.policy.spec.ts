import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { createPrismaAbility } from '@casl/prisma';
import { canManageEveryPlugin } from './manage-every-plugin.policy';

const abilityOf = (...rules: object[]) => createPrismaAbility(rules as never) as AppAbility;

const manage = (rule: object = {}) => ({ action: Action.manage, subject: ResourceType.Plugin, ...rule });

describe('canManageEveryPlugin (#1101)', () => {
  it('passes manage:plugin, and the wildcard staff hold', () => {
    expect(canManageEveryPlugin(abilityOf(manage()))).toBe(true);
    expect(canManageEveryPlugin(abilityOf({ action: Action.manage, subject: 'all' }))).toBe(true);
  });

  // The control: a type check alone passes on it.
  it('refuses a rule limited to one plugin, which a type check alone would pass', () => {
    const pinned = abilityOf(manage({ conditions: { id: 'p-1' } }));

    expect(pinned.can(Action.manage, ResourceType.Plugin)).toBe(true);
    expect(canManageEveryPlugin(pinned)).toBe(false);
  });

  it('refuses every plugin but one', () => {
    expect(canManageEveryPlugin(abilityOf(manage(), manage({ conditions: { id: 'p-1' }, inverted: true })))).toBe(
      false,
    );
  });

  it('refuses an ability that only reads plugins, or has no rule on them', () => {
    expect(canManageEveryPlugin(abilityOf({ action: Action.read, subject: ResourceType.Plugin }))).toBe(false);
    expect(canManageEveryPlugin(abilityOf())).toBe(false);
  });
});
