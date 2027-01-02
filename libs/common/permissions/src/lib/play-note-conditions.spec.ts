import type { PermissionSlug } from '@bge/database';
import {
  Action,
  PlayNoteSharing,
  PlayRole,
  Reach,
  ResourceType,
  ROLE_PERMISSION_CATALOG,
  SystemRole,
} from '@bge/database';
import { catalogPermission } from '@bge/testing';
import { subject } from '@casl/ability';
import { AbilityFactory } from './ability.factory';
import type { AppAbility } from './interfaces';

/**
 * Which columns of a play note its author may change, and what a check answers
 * about a note that was loaded without something its conditions read (#2011).
 * Each question is asked of real abilities, built from the shipped catalog.
 * `play-note-access.spec.ts` in the api e2e asks who each note is open to, of a
 * real database.
 */

const ME = 'user-1';
const OTHER = 'user-2';
const EVENT = 'event-1';
const HOUSEHOLD = 'hh-1';

const shippedRole = (role: SystemRole) => {
  const slugs: readonly PermissionSlug[] = ROLE_PERMISSION_CATALOG[role];

  return { role: { name: role, permissions: slugs.map((slug) => ({ permission: catalogPermission(slug) })) } };
};

const abilityOf = (held: { eventRole?: SystemRole; householdRole?: SystemRole } = {}): AppAbility =>
  new AbilityFactory().createForUser({
    id: ME,
    roles: [shippedRole(SystemRole.User)],
    householdMember: held.householdRole ? [{ householdId: HOUSEHOLD, role: shippedRole(held.householdRole) }] : [],
    eventsAttended: held.eventRole ? [{ eventId: EVENT, role: shippedRole(held.eventRole) }] : [],
    permissions: [],
  });

const onIt = (userId: string) => ({ userId, role: PlayRole.Player, accepted: true });

/** A play of the household's, at the event, that someone else recorded and the actor is on. */
const play = (named: Record<string, unknown> = {}) => {
  const sitting = { occurrenceId: 'date-1', occurrence: { eventId: EVENT, event: { deletedAt: null } } };

  return {
    id: 'play-1',
    audienceLimited: false,
    currentSitting: sitting,
    currentSittingId: 'sitting-1',
    editors: [],
    householdId: HOUSEHOLD,
    players: [onIt(ME), onIt(OTHER)],
    reach: Reach.Private,
    recordedById: 'user-3',
    sittings: [sitting],
    ...named,
  };
};

const MY_SIDE = { id: 'side-1', players: [{ userId: ME }] };
const THEIR_SIDE = { id: 'side-2', players: [{ userId: OTHER }] };

/** The actor's own private note on {@link play}, with the columns in `missing` left out as a `select` leaves them. */
const note = (named: Record<string, unknown> = {}, missing: readonly string[] = []) => {
  const row = {
    id: 'note-1',
    authorId: ME,
    platformGameId: 'platform-game-1',
    play: play(),
    playId: 'play-1',
    sharing: PlayNoteSharing.Private,
    side: null,
    sideId: null,
    text: 'Try the other door next time.',
    ...named,
  };

  return subject(
    ResourceType.PlayNote,
    Object.fromEntries(Object.entries(row).filter(([column]) => !missing.includes(column))),
  );
};

const sharedWithSide = (side: typeof MY_SIDE) => ({ sharing: PlayNoteSharing.Side, side, sideId: side.id });

describe('what an author changes on a play note (#2011)', () => {
  const author = abilityOf();
  const shares = (named: Record<string, unknown>) =>
    (['sharing', 'sideId'] as const).map((field) => author.can(Action.update, note(named), field));

  it('lets them edit the text and change the sharing, and nothing else', () => {
    const columns = ['text', 'sharing', 'sideId', 'authorId', 'playId', 'platformGameId', 'createdAt'];

    expect(columns.filter((column) => author.can(Action.update, note(), column))).toEqual([
      'text',
      'sharing',
      'sideId',
    ]);
  });

  // No role gives a note away or moves it to another play. The Owner's rule
  // covers every column, so a route leaves these out of its DTO.
  it.each(['authorId', 'playId', 'platformGameId'] as const)('lets no role but the Owner change the %s', (field) => {
    const changers = Object.values(SystemRole)
      .filter((role) => role !== SystemRole.Owner)
      .filter((role) => abilityOf({ eventRole: role, householdRole: role }).can(Action.update, note(), field));

    expect(changers).toEqual([]);
  });

  it('lets them edit the text at every level, on the play or off it', () => {
    const notes = [
      note(),
      note({ sharing: PlayNoteSharing.Audience }),
      note(sharedWithSide(THEIR_SIDE)),
      note({ play: play({ players: [onIt(OTHER)] }) }),
      note({ play: null, playId: null }),
    ];

    expect(notes.map((each) => author.can(Action.update, each, 'text'))).toEqual([true, true, true, true, true]);
  });

  // Each is the note as it will be.
  it('asks for a place on the play before a note is shared, and never before it is made private', () => {
    const offIt = { play: play({ players: [onIt(OTHER)] }) };

    expect(shares({ sharing: PlayNoteSharing.People })).toEqual([true, true]);
    expect(shares({ sharing: PlayNoteSharing.Audience })).toEqual([true, true]);
    expect(shares(sharedWithSide(MY_SIDE))).toEqual([true, true]);
    expect(shares(sharedWithSide(THEIR_SIDE))).toEqual([false, false]);

    expect(shares({ ...offIt, sharing: PlayNoteSharing.People })).toEqual([false, false]);
    expect(shares({ ...offIt, sharing: PlayNoteSharing.Audience })).toEqual([false, false]);
    expect(shares(offIt)).toEqual([true, true]);
    expect(shares({ play: null, playId: null })).toEqual([true, true]);
  });

  it("leaves someone else's note to them: nobody the play is open to edits it or shares it on", () => {
    const shared = note({ authorId: OTHER, sharing: PlayNoteSharing.Audience });
    const editors = [
      abilityOf(),
      abilityOf({ eventRole: SystemRole.EventHost }),
      abilityOf({ householdRole: SystemRole.HouseholdOwner }),
    ];

    // Control: each of them reads it.
    expect(editors.map((ability) => ability.can(Action.read, shared))).toEqual([true, true, true]);
    expect(editors.map((ability) => ability.can(Action.update, shared, 'text'))).toEqual([false, false, false]);
    expect(editors.map((ability) => ability.can(Action.update, shared, 'sharing'))).toEqual([false, false, false]);
  });
});

describe('a play note loaded without what its conditions read (#2011)', () => {
  const people = { authorId: OTHER, sharing: PlayNoteSharing.People };
  const audience = { authorId: OTHER, sharing: PlayNoteSharing.Audience };
  const side = { authorId: OTHER, ...sharedWithSide(MY_SIDE) };
  const reads = (named: Record<string, unknown>, missing: readonly string[] = [], ability = abilityOf()) =>
    ability.can(Action.read, note(named, missing));

  it('reads one that was loaded whole', () => {
    expect([reads(people), reads(audience), reads(side)]).toEqual([true, true, true]);
  });

  it('refuses a shared one without its play or its side', () => {
    expect([reads(people, ['play']), reads(audience, ['play']), reads(side, ['side'])]).toEqual([false, false, false]);
  });

  it.each(['sharing', 'playId'])('refuses one without its %s, to whoever its play is open to', (column) => {
    for (const ability of [
      abilityOf(),
      abilityOf({ eventRole: SystemRole.EventHost }),
      abilityOf({ householdRole: SystemRole.HouseholdOwner }),
    ]) {
      expect([reads(people, [column], ability), reads(audience, [column], ability)]).toEqual([false, false]);
    }
  });

  it('refuses one shared with a side without its `sideId`', () => {
    expect(reads(side, ['sideId'])).toBe(false);
  });

  it('takes nobody for the author of one without its author', () => {
    const actions = [Action.read, Action.update, Action.delete];

    expect(actions.map((action) => abilityOf().can(action, note({}, ['authorId'])))).toEqual([false, false, false]);
    expect(abilityOf().can(Action.update, note({ sharing: PlayNoteSharing.People }, ['authorId']), 'text')).toBe(false);
  });

  // Through the household alone, where only the limit could refuse them.
  it('refuses one whose play was loaded without its limit, to whoever a limit would keep out', () => {
    const member = abilityOf({ householdRole: SystemRole.HouseholdMember });
    const notOnIt = { players: [onIt(OTHER)] };

    expect(reads({ ...audience, play: play(notOnIt) }, [], member)).toBe(true);
    expect(reads({ ...audience, play: play({ ...notOnIt, audienceLimited: undefined }) }, [], member)).toBe(false);
  });
});
