import { ROLE_PERMISSION_CATALOG, SystemRole } from '@bge/database';
import { PermissionUpdatedEvent, RolePermissionChangedEvent } from '@bge/permission-catalog';
import type { AbilityService, AppAbility } from '@bge/permissions';
import { AbilityFactory } from '@bge/permissions';
import { SERVER_LOG_LEVELS } from '@bge/server-logs';
import { catalogPermission } from '@bge/testing';
import { ServerLogsLiveTopic } from './server-logs.live-topic';

const TOPICS = [
  'server:logs:trace',
  'server:logs:debug',
  'server:logs:info',
  'server:logs:warn',
  'server:logs:error',
  'server:logs:fatal',
];

/** The ability of a user holding `roles` as the permission catalog ships them. */
const abilityOf = (...roles: SystemRole[]): AppAbility =>
  new AbilityFactory().createForUser({
    id: 'user-1',
    eventsAttended: [],
    householdMember: [],
    permissions: [],
    roles: roles.map((name) => ({
      role: {
        name,
        permissions: ROLE_PERMISSION_CATALOG[name].map((slug) => ({ permission: catalogPermission(slug) })),
      },
    })),
  } as never);

const topicFor = (abilities: AppAbility[]): ServerLogsLiveTopic =>
  new ServerLogsLiveTopic({ getCurrentAbilities: () => abilities } as unknown as AbilityService);

describe('ServerLogsLiveTopic (#876)', () => {
  it('is named for what it follows', () => {
    expect(topicFor([]).name).toBe('server-logs');
  });

  it('owns one live topic per level, and no other', () => {
    const topic = topicFor([]);

    expect(TOPICS.map((name) => topic.parse(name))).toEqual([...SERVER_LOG_LEVELS]);
    expect(topic.parse('server:logs')).toBeNull();
    expect(topic.parse('server:logs:silent')).toBeNull();
    expect(topic.parse('event:1:chat')).toBeNull();
  });

  it.each([
    ['an Owner', [abilityOf(SystemRole.User, SystemRole.Owner)]],
    ['an Admin', [abilityOf(SystemRole.User, SystemRole.Admin)]],
  ])('admits %s', async (_, abilities) => {
    await expect(topicFor(abilities).authorize()).resolves.toEqual({ allowed: true, state: null });
  });

  // A Moderator reads every type, which is why the check isn't for `read`.
  it.each([
    ['a Moderator', [abilityOf(SystemRole.User, SystemRole.Moderator)]],
    ['a user', [abilityOf(SystemRole.User)]],
    ['an anonymous user', [new AbilityFactory().createForUser(null)]],
    ['an actor with no ability', []],
    ["an Admin's narrower key", [abilityOf(SystemRole.User, SystemRole.Admin), abilityOf(SystemRole.User)]],
  ])('refuses %s as if the live topic did not exist', async (_, abilities) => {
    await expect(topicFor(abilities).authorize()).resolves.toEqual({
      allowed: false,
      refusal: 'not-found',
    });
  });

  it('checks the followers of every level again on a permission catalog edit (#876)', () => {
    const { affectedBy } = topicFor([]);

    expect(affectedBy.map(({ event }) => event).sort()).toEqual(
      [PermissionUpdatedEvent.eventName, RolePermissionChangedEvent.eventName].sort(),
    );
    for (const { targets } of affectedBy) {
      expect(targets(undefined)).toEqual(TOPICS.map((topic) => ({ topic })));
    }
  });
});
