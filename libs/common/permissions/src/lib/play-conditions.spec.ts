import type { PermissionSlug } from '@bge/database';
import { Action, PlayRole, ResourceType, ROLE_PERMISSION_CATALOG, SystemRole } from '@bge/database';
import { catalogPermission } from '@bge/testing';
import { subject } from '@casl/ability';
import { AbilityFactory } from './ability.factory';
import type { AppAbility } from './interfaces';

/**
 * An event role reaches a play through its current sitting (#2007): the one
 * related record that says which event the play is at now. Each question is
 * asked of the role's real ability, built from the shipped catalog, about an
 * instance shaped like the one a play route builds.
 *
 * The user holds the event role and not `User`. `User` joins any play without
 * a condition, so with it every refused join below would be allowed.
 */

const EVENT = 'event-1';

/** The current sittings a play can have, and whether a role at {@link EVENT} reaches it. */
const SITTINGS = [
  ['a sitting at the event', { occurrence: { eventId: EVENT } }, true],
  ['a sitting at another event', { occurrence: { eventId: 'event-2' } }, false],
  ['a sitting at no event', { occurrence: null }, false],
  ['no current sitting', null, false],
] as const;

type Sitting = (typeof SITTINGS)[number][1];

const ability = (role: SystemRole): AppAbility => {
  const slugs: readonly PermissionSlug[] = ROLE_PERMISSION_CATALOG[role];

  return new AbilityFactory().createForUser({
    id: 'user-1',
    roles: [],
    householdMember: [],
    eventsAttended: [
      {
        eventId: EVENT,
        role: {
          role: { name: role, permissions: slugs.map((slug) => ({ permission: catalogPermission(slug) })) },
        },
      },
    ],
    permissions: [],
  });
};

describe('Event roles and the current sitting of a play (#2007)', () => {
  describe.each([
    ['records', SystemRole.EventParticipant, Action.create],
    ['edits', SystemRole.EventParticipant, Action.update],
    ['deletes', SystemRole.EventHost, Action.delete],
  ] as const)('who %s a play, as %s', (_verb, role, action) => {
    it.each(SITTINGS)('%s', (_name, currentSitting, allowed) => {
      expect(ability(role).can(action, subject(ResourceType.Play, { id: 'play-1', currentSitting }))).toBe(allowed);
    });
  });

  describe('who watches a play, as EventSpectator', () => {
    const joins = (place: { role: PlayRole; userId: string | null }, currentSitting: Sitting) =>
      ability(SystemRole.EventSpectator).can(
        Action.create,
        subject(ResourceType.PlayPlayer, { ...place, play: { currentSitting } }),
      );

    it.each(SITTINGS)('%s', (_name, currentSitting, allowed) => {
      expect(joins({ role: PlayRole.Spectator, userId: 'user-1' }, currentSitting)).toBe(allowed);
    });

    // At the event, where the join above is allowed.
    it.each([
      ['as someone who played', { role: PlayRole.Player, userId: 'user-1' }],
      ['as the game master', { role: PlayRole.GameMaster, userId: 'user-1' }],
      ['for another user', { role: PlayRole.Spectator, userId: 'user-2' }],
      ['for someone recorded by name', { role: PlayRole.Spectator, userId: null }],
    ])('is refused a join %s', (_name, place) => {
      expect(joins(place, { occurrence: { eventId: EVENT } })).toBe(false);
    });
  });
});
