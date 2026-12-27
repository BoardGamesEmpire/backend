import type { PermissionSlug } from '@bge/database';
import { Action, PlayEditing, PlayRole, Reach, ResourceType, ROLE_PERMISSION_CATALOG, SystemRole } from '@bge/database';
import { catalogPermission } from '@bge/testing';
import { subject } from '@casl/ability';
import { AbilityFactory } from './ability.factory';
import type { AppAbility } from './interfaces';

/**
 * Who reads, edits, deletes and joins a play (#2007, #2008). Each question is
 * asked of real abilities, built from the shipped catalog, about an instance
 * shaped like the one a play route builds. `play-access.spec.ts` in the api e2e
 * asks the same rules of a real database.
 *
 * Every update names a field, as a route has to: `'status'` stands for the
 * shared record and `'editing'` for who can edit and see it. With no field, a
 * right to change one would answer for the other.
 */

const ME = 'user-1';
const OTHER = 'user-2';
const EVENT = 'event-1';
const HOUSEHOLD = 'hh-1';

/** Whether a play's household, or its sitting's event, is there or was deleted: deleting either keeps its row. */
const LIVE = { deletedAt: null };
const DELETED = { deletedAt: new Date('2026-12-20T00:00:00.000Z') };

/** The current sittings a play can have, and whether a role at {@link EVENT} reaches it. */
const SITTINGS = [
  ['a sitting at the event', { occurrenceId: 'date-1', occurrence: { eventId: EVENT, event: LIVE } }, true],
  ['a sitting at another event', { occurrenceId: 'date-2', occurrence: { eventId: 'event-2', event: LIVE } }, false],
  ['a sitting at no event', { occurrenceId: null, occurrence: null }, false],
  ['no current sitting', null, false],
] as const;

type Sitting = (typeof SITTINGS)[number][1];

const [[, AT_EVENT], [, AT_ANOTHER_EVENT], [, AT_NO_EVENT]] = SITTINGS;
const AT_DELETED_EVENT = { ...AT_EVENT, occurrence: { ...AT_EVENT.occurrence, event: DELETED } };

const EVENT_ROLES = [
  SystemRole.EventHost,
  SystemRole.EventCoHost,
  SystemRole.EventOrganizer,
  SystemRole.EventModerator,
  SystemRole.EventParticipant,
  SystemRole.EventGuest,
  SystemRole.EventSpectator,
] as const;
const RUNS_THE_NIGHT: readonly SystemRole[] = [SystemRole.EventHost, SystemRole.EventCoHost, SystemRole.EventOrganizer];

const HOUSEHOLD_ROLES = [
  SystemRole.HouseholdOwner,
  SystemRole.HouseholdAdmin,
  SystemRole.HouseholdMember,
  SystemRole.HouseholdGuest,
] as const;

interface Held {
  readonly eventRole?: SystemRole;
  readonly householdRole?: SystemRole;

  /** Whether `User` is held too, as every signed-in user's is. */
  readonly user?: boolean;
}

const shippedRole = (role: SystemRole) => {
  const slugs: readonly PermissionSlug[] = ROLE_PERMISSION_CATALOG[role];

  return { role: { name: role, permissions: slugs.map((slug) => ({ permission: catalogPermission(slug) })) } };
};

const abilityOf = ({ eventRole, householdRole, user = false }: Held): AppAbility =>
  new AbilityFactory().createForUser({
    id: ME,
    roles: user ? [shippedRole(SystemRole.User)] : [],
    householdMember: householdRole ? [{ householdId: HOUSEHOLD, role: shippedRole(householdRole) }] : [],
    eventsAttended: eventRole ? [{ eventId: EVENT, role: shippedRole(eventRole) }] : [],
    permissions: [],
  });

/** An event role alone, so a refusal below is not answered by `User`. */
const ability = (role: SystemRole): AppAbility => abilityOf({ eventRole: role });

/** A place on the play, as someone who played and accepted it unless said otherwise. */
const place = (named: Record<string, unknown> = {}) => ({
  userId: ME,
  role: PlayRole.Player,
  accepted: true,
  user: { friendshipsRequested: [], friendshipsReceived: [], extendedNetwork: [] },
  ...named,
});

/** A play recorded by someone else, on its own and open to its players, with nobody on it. */
const play = (named: Record<string, unknown> = {}) => {
  const currentSitting = named['currentSitting'] === undefined ? AT_NO_EVENT : (named['currentSitting'] as Sitting);

  return subject(ResourceType.Play, {
    id: 'play-1',
    recordedById: OTHER,
    householdId: null,
    household: named['householdId'] ? LIVE : null,
    editing: PlayEditing.Players,
    audienceLimited: false,
    reach: Reach.Private,
    currentSitting,
    currentSittingId: currentSitting === null ? null : 'sitting-1',
    sittings: currentSitting === null ? [] : [currentSitting],
    players: [],
    editors: [],
    ...named,
  });
};

const edits = (held: AppAbility, named: Record<string, unknown>) => held.can(Action.update, play(named), 'status');
const changesAccess = (held: AppAbility, named: Record<string, unknown>) =>
  held.can(Action.update, play(named), 'editing');

/** Whether `held` answers `ask` at each editing level, in the order {@link PlayEditing} lists them. */
const atEachLevel = (ask: (editing: PlayEditing) => boolean) =>
  Object.fromEntries(Object.values(PlayEditing).map((editing) => [editing, ask(editing)]));

describe('Event roles and the current sitting of a play (#2007)', () => {
  it.each(SITTINGS)('who records a play, as EventParticipant: %s', (_name, currentSitting, allowed) => {
    expect(ability(SystemRole.EventParticipant).can(Action.create, play({ currentSitting, recordedById: ME }))).toBe(
      allowed,
    );
  });

  // At Everyone, where the role by itself is enough.
  it.each(SITTINGS)('who edits a play, as EventParticipant: %s', (_name, currentSitting, allowed) => {
    expect(edits(ability(SystemRole.EventParticipant), { currentSitting, editing: PlayEditing.Everyone })).toBe(
      allowed,
    );
  });

  it.each(SITTINGS)('who deletes a play, as EventHost: %s', (_name, currentSitting, allowed) => {
    expect(ability(SystemRole.EventHost).can(Action.delete, play({ currentSitting }))).toBe(allowed);
  });

  describe('who watches a play, as EventSpectator', () => {
    const joins = (
      named: { role: PlayRole; userId: string | null },
      currentSitting: Sitting,
      held = ability(SystemRole.EventSpectator),
    ) =>
      held.can(
        Action.create,
        subject(ResourceType.PlayPlayer, {
          ...named,
          play: { currentSitting, audienceLimited: false, editing: PlayEditing.Players, householdId: null },
        }),
      );

    it.each(SITTINGS)('%s', (_name, currentSitting, allowed) => {
      expect(joins({ role: PlayRole.Spectator, userId: ME }, currentSitting)).toBe(allowed);
    });

    // At the event, where the join above is allowed.
    it.each([
      ['as someone who played', { role: PlayRole.Player, userId: ME }],
      ['as the game master', { role: PlayRole.GameMaster, userId: ME }],
      ['for another user', { role: PlayRole.Spectator, userId: OTHER }],
      ['for someone recorded by name', { role: PlayRole.Spectator, userId: null }],
    ])('is refused a join %s', (_name, named) => {
      expect(joins(named, AT_EVENT)).toBe(false);
    });

    // `User` once let anyone join any play, which undid the refusal above
    // (#2008).
    it('refuses a spectator joining as a player, with User held too (#2008)', () => {
      const spectator = abilityOf({ eventRole: SystemRole.EventSpectator, user: true });

      expect(joins({ role: PlayRole.Player, userId: ME }, AT_EVENT, spectator)).toBe(false);
      expect(joins({ role: PlayRole.Spectator, userId: ME }, AT_EVENT, spectator)).toBe(true);
    });
  });
});

describe('Who edits a play, by its editing level (#2008)', () => {
  it.each([SystemRole.EventHost, SystemRole.EventCoHost, SystemRole.EventOrganizer])(
    'lets a host, a co-host and an organizer edit at every level, and change the level: %s',
    (role) => {
      const everyLevel = { Locked: true, Players: true, Everyone: true };
      const held = ability(role);

      expect(atEachLevel((editing) => edits(held, { currentSitting: AT_EVENT, editing }))).toEqual(everyLevel);
      expect(atEachLevel((editing) => changesAccess(held, { currentSitting: AT_EVENT, editing }))).toEqual(everyLevel);
      expect(edits(held, { currentSitting: AT_ANOTHER_EVENT })).toBe(false);
      expect(changesAccess(held, { currentSitting: AT_ANOTHER_EVENT })).toBe(false);
    },
  );

  // Anyone who can edit a play may move it to an event they host, so the move
  // hands over the edit and not the access. The recorder keeps that.
  it.each(RUNS_THE_NIGHT)(
    'lets %s edit a play that came from somewhere else, and not change its access while its recorder is here',
    (role) => {
      const held = abilityOf({ eventRole: role, user: true });

      for (const before of [AT_ANOTHER_EVENT, AT_NO_EVENT]) {
        const moved = { currentSitting: AT_EVENT, sittings: [before, AT_EVENT] };

        expect(edits(held, moved)).toBe(true);
        expect(changesAccess(held, moved)).toBe(false);
        expect(changesAccess(held, { ...moved, recordedById: ME })).toBe(true);
        // Nobody else is left to, so the event it is at does.
        expect(changesAccess(held, { ...moved, recordedById: null })).toBe(true);
      }

      // Two sittings at the same event are no move.
      expect(changesAccess(held, { currentSitting: AT_EVENT, sittings: [AT_EVENT, AT_EVENT] })).toBe(true);
      // Moved on from here, with its recorder gone: the event it is at now has it.
      expect(
        changesAccess(held, {
          currentSitting: AT_ANOTHER_EVENT,
          sittings: [AT_EVENT, AT_ANOTHER_EVENT],
          recordedById: null,
        }),
      ).toBe(false);
    },
  );

  it('lets a participant edit at Everyone and refuses them at Players and Locked', () => {
    const participant = abilityOf({ eventRole: SystemRole.EventParticipant, user: true });

    expect(atEachLevel((editing) => edits(participant, { currentSitting: AT_EVENT, editing }))).toEqual({
      Locked: false,
      Players: false,
      Everyone: true,
    });
    // They can't see a limited play, so Everyone doesn't let them edit it.
    expect(edits(participant, { currentSitting: AT_EVENT, editing: PlayEditing.Everyone, audienceLimited: true })).toBe(
      false,
    );
  });

  // None of the three records plays, so Everyone doesn't mean them.
  it.each([SystemRole.EventModerator, SystemRole.EventGuest, SystemRole.EventSpectator])(
    'lets %s edit no play through their event role, chosen or not',
    (role) => {
      const held = abilityOf({ eventRole: role, user: true });
      const here = { currentSitting: AT_EVENT, editors: [{ userId: ME }] };

      expect(atEachLevel((editing) => edits(held, { ...here, editing }))).toEqual({
        Locked: false,
        Players: false,
        Everyone: false,
      });
      expect(changesAccess(held, { ...here, editing: PlayEditing.Everyone })).toBe(false);
    },
  );

  it('lets a participant chosen as an editor edit a locked play, and not change its level', () => {
    const participant = abilityOf({ eventRole: SystemRole.EventParticipant, user: true });
    const locked = { currentSitting: AT_EVENT, editing: PlayEditing.Locked };

    expect(edits(participant, { ...locked, editors: [{ userId: ME }] })).toBe(true);
    expect(edits(participant, { ...locked, editors: [{ userId: OTHER }] })).toBe(false);
    expect(changesAccess(participant, { ...locked, editors: [{ userId: ME }] })).toBe(false);
    // Chosen while they attend the event the play is at: elsewhere it grants nothing.
    expect(edits(participant, { ...locked, currentSitting: AT_ANOTHER_EVENT, editors: [{ userId: ME }] })).toBe(false);
  });

  it.each([PlayRole.Player, PlayRole.GameMaster])(
    'lets an accepted player edit at Players and Everyone, and refuses them at Locked unless chosen: %s',
    (role) => {
      const user = abilityOf({ user: true });
      const players = [place({ role })];

      expect(atEachLevel((editing) => edits(user, { editing, players }))).toEqual({
        Locked: false,
        Players: true,
        Everyone: true,
      });
      expect(edits(user, { editing: PlayEditing.Locked, players, editors: [{ userId: ME }] })).toBe(true);
      expect(changesAccess(user, { editing: PlayEditing.Everyone, players })).toBe(false);
    },
  );

  it('refuses a player who has not accepted, one whose acceptance was not loaded, and an accepted spectator', () => {
    const user = abilityOf({ user: true });

    // Chosen too, so only the place can refuse them.
    for (const named of [{ accepted: false }, { accepted: undefined }, { role: PlayRole.Spectator }]) {
      expect(edits(user, { editing: PlayEditing.Everyone, players: [place(named)], editors: [{ userId: ME }] })).toBe(
        false,
      );
    }

    // Someone else's acceptance is not theirs.
    expect(edits(user, { players: [place({ accepted: false }), place({ userId: OTHER })] })).toBe(false);
  });

  it('opens a locked play to its accepted players once whoever recorded it is gone, and only away from an event and a household', () => {
    const user = abilityOf({ user: true });
    const left = { editing: PlayEditing.Locked, recordedById: null, players: [place()] };

    expect(edits(user, left)).toBe(true);
    expect(edits(user, { ...left, currentSitting: null })).toBe(true);
    expect(edits(user, { ...left, recordedById: OTHER })).toBe(false);
    expect(edits(user, { ...left, householdId: HOUSEHOLD })).toBe(false);
    expect(edits(user, { ...left, currentSitting: AT_EVENT })).toBe(false);
    expect(edits(user, { ...left, players: [place({ accepted: false })] })).toBe(false);
  });

  // Deleting either keeps its row, so the play still names it (#2008).
  it('opens a locked play whose recorder is gone once its household or its event is deleted', () => {
    const user = abilityOf({ user: true });
    const left = { editing: PlayEditing.Locked, recordedById: null, players: [place()] };
    const ofHousehold = { ...left, householdId: HOUSEHOLD };

    expect(edits(user, { ...ofHousehold, household: DELETED })).toBe(true);
    expect(edits(user, { ...ofHousehold, household: LIVE })).toBe(false);
    // Not loaded, so nothing says it was deleted.
    expect(edits(user, { ...ofHousehold, household: undefined })).toBe(false);

    expect(edits(user, { ...left, currentSitting: AT_DELETED_EVENT })).toBe(true);
    expect(edits(user, { ...left, currentSitting: { ...AT_EVENT, occurrence: { eventId: EVENT } } })).toBe(false);
    // One of the two is still there to look after it.
    expect(edits(user, { ...ofHousehold, household: DELETED, currentSitting: AT_EVENT })).toBe(false);
    expect(edits(user, { ...ofHousehold, currentSitting: AT_DELETED_EVENT })).toBe(false);
  });

  // Otherwise a Public play would stay Public for good, whoever it names (#2008).
  it('lets the accepted players change the access of a play whose recorder is gone, away from an event and a household', () => {
    const user = abilityOf({ user: true });
    const left = { recordedById: null, players: [place()] };

    for (const editing of Object.values(PlayEditing)) {
      expect(changesAccess(user, { ...left, editing })).toBe(true);
    }

    expect(changesAccess(user, { ...left, recordedById: OTHER })).toBe(false);
    expect(changesAccess(user, { ...left, householdId: HOUSEHOLD })).toBe(false);
    expect(changesAccess(user, { ...left, currentSitting: AT_EVENT })).toBe(false);
    expect(changesAccess(user, { ...left, players: [place({ accepted: false })] })).toBe(false);
    expect(changesAccess(user, { ...left, players: [place({ role: PlayRole.Spectator })] })).toBe(false);
  });

  it.each(HOUSEHOLD_ROLES)(
    'lets the owners and admins change the access of a household play whose recorder is gone, and nobody at an event: %s',
    (role) => {
      const held = abilityOf({ householdRole: role, user: true });
      const looksAfterIt = role === SystemRole.HouseholdOwner || role === SystemRole.HouseholdAdmin;
      const left = { householdId: HOUSEHOLD, recordedById: null, editing: PlayEditing.Locked, audienceLimited: true };

      expect(changesAccess(held, left)).toBe(looksAfterIt);
      expect(changesAccess(held, { ...left, currentSitting: AT_DELETED_EVENT })).toBe(looksAfterIt);
      expect(changesAccess(held, { ...left, currentSitting: AT_EVENT })).toBe(false);
      expect(changesAccess(held, { ...left, recordedById: OTHER })).toBe(false);
      expect(changesAccess(held, { ...left, householdId: 'hh-2' })).toBe(false);
    },
  );

  it('lets whoever recorded a play edit it and change its level, at every level', () => {
    const user = abilityOf({ user: true });

    for (const editing of Object.values(PlayEditing)) {
      expect(edits(user, { editing, recordedById: ME })).toBe(true);
      expect(changesAccess(user, { editing, recordedById: ME })).toBe(true);
      expect(changesAccess(user, { editing })).toBe(false);
    }
  });

  it('lets a member role edit a household play at Everyone only, and not while it is at an event, and a guest at no level', () => {
    const member = abilityOf({ householdRole: SystemRole.HouseholdMember, user: true });
    const guest = abilityOf({ householdRole: SystemRole.HouseholdGuest, user: true });
    const everyone = { householdId: HOUSEHOLD, editing: PlayEditing.Everyone };
    const never = { Locked: false, Players: false, Everyone: false };

    expect(atEachLevel((editing) => edits(member, { householdId: HOUSEHOLD, editing }))).toEqual({
      ...never,
      Everyone: true,
    });
    expect(atEachLevel((editing) => edits(guest, { householdId: HOUSEHOLD, editing }))).toEqual(never);

    expect(edits(member, { ...everyone, currentSitting: null })).toBe(true);
    expect(edits(member, { ...everyone, currentSitting: AT_EVENT })).toBe(false);
    expect(edits(member, { ...everyone, currentSitting: AT_DELETED_EVENT })).toBe(true);
    expect(edits(member, { ...everyone, audienceLimited: true })).toBe(false);
    expect(edits(member, { ...everyone, householdId: 'hh-2' })).toBe(false);
  });

  // They look after the household's plays, and the level is its recorder's to
  // set, or the hosts' at an event (#2008).
  it.each([SystemRole.HouseholdOwner, SystemRole.HouseholdAdmin])(
    'lets %s edit a locked, limited household play, and not change its level',
    (role) => {
      const held = abilityOf({ householdRole: role, user: true });
      const locked = { householdId: HOUSEHOLD, editing: PlayEditing.Locked, audienceLimited: true };

      expect(edits(held, locked)).toBe(true);
      expect(changesAccess(held, locked)).toBe(false);
    },
  );

  // Moving a play into a household, naming who recorded it or moving it to
  // another sitting changes whose rules it follows, so no editor does it until a
  // route decides how (#478). A sitting at an event they host would let them
  // edit a play locked to them.
  it.each(['householdId', 'recordedById', 'currentSittingId'] as const)(
    'lets nobody change the %s of a play',
    (field) => {
      const everyRole = Object.values(SystemRole).filter((role) => role !== SystemRole.Owner);
      const mine = play({
        recordedById: ME,
        householdId: HOUSEHOLD,
        currentSitting: AT_EVENT,
        editing: PlayEditing.Everyone,
        players: [place()],
        editors: [{ userId: ME }],
      });
      const changers = everyRole.filter((role) =>
        abilityOf({ user: true, eventRole: role, householdRole: role }).can(Action.update, mine, field),
      );

      expect(changers).toEqual([]);
    },
  );
});

describe('Who deletes a play (#2008)', () => {
  it('refuses a host the delete when a sitting was at another event or at none', () => {
    const host = ability(SystemRole.EventHost);
    const deletes = (sittings: readonly Sitting[]) =>
      host.can(Action.delete, play({ currentSitting: AT_EVENT, sittings }));

    expect(deletes([AT_EVENT, AT_EVENT])).toBe(true);
    expect(deletes([AT_EVENT, AT_ANOTHER_EVENT])).toBe(false);
    expect(deletes([AT_EVENT, AT_NO_EVENT])).toBe(false);
    // A play with no sittings has none at another event either.
    expect(host.can(Action.delete, play({ currentSitting: null, sittings: [] }))).toBe(false);
    expect(host.can(Action.delete, play({ currentSitting: AT_EVENT, sittings: undefined }))).toBe(false);
  });

  // An event moderator doesn't see a limited play, so they don't delete one.
  it("lets nobody delete a play they can't read, through any event role", () => {
    const here = { currentSitting: AT_EVENT };
    const rolesThat = (action: Action, named: Record<string, unknown>) =>
      EVENT_ROLES.filter((role) => ability(role).can(action, play({ ...here, ...named })));

    expect(rolesThat(Action.delete, {})).toEqual([
      SystemRole.EventHost,
      SystemRole.EventCoHost,
      SystemRole.EventModerator,
    ]);
    expect(rolesThat(Action.delete, { audienceLimited: true })).toEqual([SystemRole.EventHost, SystemRole.EventCoHost]);
    expect(rolesThat(Action.read, { audienceLimited: true })).toEqual(RUNS_THE_NIGHT);
    // Nor one that was at another event too.
    expect(rolesThat(Action.delete, { sittings: [AT_EVENT, AT_ANOTHER_EVENT] })).toEqual([]);
  });

  // A deleted household can be restored, and its plays come back with it.
  it('refuses whoever recorded it the delete of a play whose household was deleted', () => {
    const mine = { recordedById: ME, householdId: HOUSEHOLD, household: DELETED };

    expect(abilityOf({ user: true }).can(Action.delete, play(mine))).toBe(false);
  });

  it('lets whoever recorded a play at no event and in no household delete it, and refuses it with either', () => {
    const user = abilityOf({ user: true });
    const deletes = (named: Record<string, unknown>) =>
      user.can(Action.delete, play({ recordedById: ME, players: [place()], ...named }));

    expect(deletes({})).toBe(true);
    expect(deletes({ currentSitting: null })).toBe(true);
    expect(deletes({ householdId: HOUSEHOLD })).toBe(false);
    expect(deletes({ currentSitting: AT_EVENT })).toBe(false);
    // Paused at an event and finished at home, it is still part of that event's record.
    expect(deletes({ sittings: [AT_EVENT, AT_NO_EVENT] })).toBe(false);
    expect(deletes({ recordedById: OTHER })).toBe(false);
  });
});

describe('Who records a play at no event and in no household (#2008)', () => {
  it('lets a registered user record their own, and refuses one recorded as someone else, at an event or for a household', () => {
    const user = abilityOf({ user: true });
    const records = (named: Record<string, unknown>) => user.can(Action.create, play({ recordedById: ME, ...named }));

    expect(records({})).toBe(true);
    expect(records({ recordedById: OTHER })).toBe(false);
    expect(records({ householdId: HOUSEHOLD })).toBe(false);
    expect(records({ currentSitting: AT_EVENT })).toBe(false);
    // A play is recorded with its first sitting, which carries its date.
    expect(records({ currentSitting: null })).toBe(false);
  });
});

describe('Who records a play at an event or for a household (#2008)', () => {
  // Whoever recorded a play edits it and chooses who sees it, so nobody records
  // one in someone else's name.
  it('records it as the acting user and as nobody else', () => {
    const atEvent = { currentSitting: AT_EVENT };
    const forHousehold = { householdId: HOUSEHOLD };
    const participant = abilityOf({ eventRole: SystemRole.EventParticipant, user: true });
    const member = abilityOf({ householdRole: SystemRole.HouseholdMember, user: true });

    for (const [held, where] of [
      [participant, atEvent],
      [member, forHousehold],
    ] as const) {
      expect(held.can(Action.create, play({ ...where, recordedById: ME }))).toBe(true);
      expect(held.can(Action.create, play({ ...where, recordedById: OTHER }))).toBe(false);
      expect(held.can(Action.create, play({ ...where, recordedById: null }))).toBe(false);
    }
  });

  // The create permissions are alternatives, so a play that names an event and
  // a household passes when either allows it. The play README says to ask about
  // each alone, and this holds that asking that way refuses the wrong half.
  it('answers for the event and for the household when each is asked about alone', () => {
    const participant = abilityOf({ eventRole: SystemRole.EventParticipant, user: true });
    const member = abilityOf({ householdRole: SystemRole.HouseholdMember, user: true });
    const both = abilityOf({
      eventRole: SystemRole.EventParticipant,
      householdRole: SystemRole.HouseholdMember,
      user: true,
    });
    const asks = (held: AppAbility) => ({
      event: held.can(Action.create, play({ recordedById: ME, currentSitting: AT_EVENT })),
      household: held.can(Action.create, play({ recordedById: ME, householdId: HOUSEHOLD, currentSitting: null })),
    });

    expect(asks(participant)).toEqual({ event: true, household: false });
    expect(asks(member)).toEqual({ event: false, household: true });
    expect(asks(both)).toEqual({ event: true, household: true });
  });
});

describe('Who reads a play (#2008)', () => {
  it('shows a play to whoever recorded it and to everyone on it, accepted or not, whatever its limit', () => {
    const user = abilityOf({ user: true });
    const reads = (named: Record<string, unknown>) =>
      user.can(Action.read, play({ audienceLimited: true, editing: PlayEditing.Locked, ...named }));

    expect(reads({ recordedById: ME })).toBe(true);
    expect(reads({ players: [place()] })).toBe(true);
    expect(reads({ players: [place({ accepted: false })] })).toBe(true);
    expect(reads({ players: [place({ role: PlayRole.Spectator })] })).toBe(true);
    expect(reads({ players: [place({ userId: OTHER })] })).toBe(false);
    expect(reads({})).toBe(false);
  });

  it.each(EVENT_ROLES)('shows a play to %s at every event it was played at, unless it is limited', (role) => {
    const held = ability(role);
    const reads = (named: Record<string, unknown>) => held.can(Action.read, play(named));

    expect(reads({ currentSitting: AT_EVENT })).toBe(true);
    // Paused here, and finished at another event.
    expect(reads({ currentSitting: AT_ANOTHER_EVENT, sittings: [AT_EVENT, AT_ANOTHER_EVENT] })).toBe(true);
    expect(reads({ currentSitting: AT_ANOTHER_EVENT })).toBe(false);
    expect(reads({ currentSitting: AT_NO_EVENT })).toBe(false);
    // Whoever runs the event it is at now still sees it.
    expect(reads({ currentSitting: AT_EVENT, audienceLimited: true })).toBe(RUNS_THE_NIGHT.includes(role));
    expect(
      reads({
        currentSitting: AT_ANOTHER_EVENT,
        sittings: [AT_EVENT, AT_ANOTHER_EVENT],
        audienceLimited: true,
      }),
    ).toBe(false);
  });

  it('shows a limited play to a participant chosen to edit it, and to no other role chosen', () => {
    const chosen = { currentSitting: AT_EVENT, audienceLimited: true, editors: [{ userId: ME }] };
    const readers = EVENT_ROLES.filter((role) => ability(role).can(Action.read, play(chosen)));

    expect(readers).toEqual([...RUNS_THE_NIGHT, SystemRole.EventParticipant]);
    expect(ability(SystemRole.EventParticipant).can(Action.read, play({ ...chosen, editors: [] }))).toBe(false);
  });

  it.each(HOUSEHOLD_ROLES)('shows a household play to %s, unless it is limited', (role) => {
    const held = abilityOf({ householdRole: role, user: true });
    const looksAfterIt = role === SystemRole.HouseholdOwner || role === SystemRole.HouseholdAdmin;

    expect(held.can(Action.read, play({ householdId: HOUSEHOLD }))).toBe(true);
    expect(held.can(Action.read, play({ householdId: 'hh-2' }))).toBe(false);
    expect(held.can(Action.read, play({ householdId: HOUSEHOLD, audienceLimited: true }))).toBe(looksAfterIt);
  });
});

describe("Who a play's reach admits (#2008)", () => {
  /** A user the acting user is an accepted friend of. */
  const myFriend = {
    friendshipsRequested: [{ addresseeId: ME, status: 'Accepted' }],
    friendshipsReceived: [],
    extendedNetwork: [],
  };

  const reads = (named: Record<string, unknown>) =>
    abilityOf({ user: true }).can(Action.read, play({ reach: Reach.Friends, ...named }));

  it.each([PlayRole.Player, PlayRole.GameMaster])(
    'reaches the friends of an accepted player and an accepted game master: %s',
    (role) => {
      expect(reads({ players: [place({ userId: OTHER, role, user: myFriend })] })).toBe(true);
      expect(reads({ players: [place({ userId: OTHER, role, user: myFriend })], reach: Reach.Private })).toBe(false);
      expect(reads({ players: [place({ userId: OTHER, role, user: myFriend })], audienceLimited: true })).toBe(false);
    },
  );

  it.each([
    ['a player who has not accepted', { players: [place({ userId: OTHER, user: myFriend, accepted: false })] }],
    ['an accepted spectator', { players: [place({ userId: OTHER, user: myFriend, role: PlayRole.Spectator })] }],
    // One person's acceptance and another's friendship don't add up.
    [
      'a player who has not accepted, beside a stranger who has',
      { players: [place({ userId: OTHER, user: myFriend, accepted: false }), place({ userId: 'user-3' })] },
    ],
    ['someone who only recorded it', { recordedBy: myFriend }],
  ])('does not reach the friends of %s', (_name, named) => {
    expect(reads(named)).toBe(false);
  });
});

describe('Who joins a play as a player (#2008)', () => {
  const joins = (held: AppAbility, onPlay: Record<string, unknown>, userId: string | null = ME) =>
    held.can(
      Action.create,
      subject(ResourceType.PlayPlayer, {
        userId,
        role: PlayRole.Player,
        // The whole play, as a route has to load it: a test for null passes on a
        // column left out, and a play at an event would read as one at none.
        play: play(onPlay),
      }),
    );

  it("lets a participant join a play that takes players, and refuses a locked one, a limited one and someone else's place", () => {
    const participant = abilityOf({ eventRole: SystemRole.EventParticipant, user: true });
    const here = { currentSitting: AT_EVENT };

    expect(atEachLevel((editing) => joins(participant, { ...here, editing }))).toEqual({
      Locked: false,
      Players: true,
      Everyone: true,
    });
    expect(joins(participant, { ...here, audienceLimited: true })).toBe(false);
    expect(joins(participant, here, OTHER)).toBe(false);
    expect(joins(participant, here, null)).toBe(false);
    expect(joins(participant, { currentSitting: AT_ANOTHER_EVENT })).toBe(false);
  });

  it('lets every household role join a household play that takes players, and no other', () => {
    for (const householdRole of HOUSEHOLD_ROLES) {
      const held = abilityOf({ householdRole, user: true });

      expect(joins(held, { householdId: HOUSEHOLD })).toBe(true);
      expect(joins(held, { householdId: HOUSEHOLD, editing: PlayEditing.Locked })).toBe(false);
      expect(joins(held, { householdId: HOUSEHOLD, audienceLimited: true })).toBe(false);
      expect(joins(held, { householdId: HOUSEHOLD }, OTHER)).toBe(false);
      expect(joins(held, { householdId: 'hh-2' })).toBe(false);
    }
  });

  // Joining makes them an accepted player, who edits the play. While it is at
  // an event that is the event's to give, or a household role would let someone
  // who only watches there, or isn't there, edit its plays (#2008).
  it("lets no household role join a household play while it is at an event, a spectator's included", () => {
    const here = { householdId: HOUSEHOLD, currentSitting: AT_EVENT };

    for (const householdRole of HOUSEHOLD_ROLES) {
      expect(joins(abilityOf({ householdRole, user: true }), here)).toBe(false);
      expect(joins(abilityOf({ householdRole, eventRole: SystemRole.EventSpectator, user: true }), here)).toBe(false);
      // Control: a role at the event that joins as a player.
      expect(joins(abilityOf({ householdRole, eventRole: SystemRole.EventGuest, user: true }), here)).toBe(true);
    }

    // Control: back at no event, the household role is enough.
    expect(joins(abilityOf({ householdRole: SystemRole.HouseholdGuest }), { householdId: HOUSEHOLD })).toBe(true);
  });

  // Reading a Public play is not joining it: joining would let a stranger edit it.
  it('refuses a stranger the join of a Public play they can read', () => {
    const stranger = abilityOf({ user: true });

    expect(stranger.can(Action.read, play({ reach: Reach.Public }))).toBe(true);
    expect(joins(stranger, { reach: Reach.Public, editing: PlayEditing.Everyone })).toBe(false);
  });
});
