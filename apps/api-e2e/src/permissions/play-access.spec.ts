import type { DatabaseService, User } from '@bge/database';
import { Action, FriendshipStatus, PlayEditing, PlayRole, Reach, ResourceType, SystemRole } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { AbilityFactory, AbilityService, PermissionsService } from '@bge/permissions';
import { arrangeExtendedNetwork, arrangeFriendship, befriend } from '@bge/testing-e2e';
import { subject } from '@casl/ability';
import type { PlayArranged } from '../database/play-fixtures';
import {
  arrangeEvent,
  arrangeHousehold,
  arrangePlay,
  arrangeSignedInUser,
  arrangeUser,
  attend,
} from '../database/play-fixtures';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Who reads, edits, changes access to and deletes a play (#2008), over the
 * seeded catalog and a real database. Plays have no routes yet (#478), so this
 * asks the permissions what the routes will ask them.
 *
 * Each question is asked twice: as the clause of a query, which is how a route
 * lists plays and binds a write, and of the loaded row, which is how one checks
 * a play it already holds. The two evaluate the same conditions through
 * different code, and a play they disagree about shows up in the cell.
 *
 * Every actor holds `User` beside whatever the table gives them, as a signed-in
 * user does, so a refusal is a refusal of everything they hold.
 */

/** One right a play gives, by the letter the tables below use. An update names its field, as a route has to. */
const RIGHTS = [
  { letter: 'R', action: Action.read },
  { letter: 'E', action: Action.update, field: 'status' },
  { letter: 'A', action: Action.update, field: 'editing' },
  { letter: 'D', action: Action.delete },
] as const;

/** What the conditions on a play read, up to the players' own friendships. */
const CHECKED_ON_A_PLAY = {
  editors: true,
  household: true,
  players: { include: { user: { include: { friendshipsRequested: true, friendshipsReceived: true } } } },
  sittings: { include: { occurrence: true } },
  currentSitting: { include: { occurrence: { include: { event: true } } } },
} as const;

type Person = { user: User };

describe('who a play is open to (#2008)', () => {
  let db: TestDatabase;
  let abilities: AbilityService;

  beforeAll(() => {
    db = createTestDatabase();
    // The graph read the server makes, uncached. No request is running, so
    // what the service reads from one is never reached.
    abilities = new AbilityService(
      {} as never,
      {} as never,
      new PermissionsService(db.client as unknown as DatabaseService, {} as never, {} as never),
      new AbilityFactory(),
    );
  });

  afterAll(async () => {
    await db.close();
  });

  const person = () => arrangeSignedInUser(db.client);

  const abilityOf = async ({ user }: Person): Promise<AppAbility> => {
    const ability = (await abilities.loadFreshUserAbilities([user.id])).get(user.id);
    if (!ability) {
      throw new Error(`No ability for user ${user.id}`);
    }

    return ability;
  };

  /**
   * Whether a query for the plays `ability` allows this on finds the play. The
   * clause is the whole `where`: nested in an `AND` beside an id, a deny-all is
   * dropped by this client, which lacks `DatabaseService`'s extension, and every
   * play would match.
   */
  const foundByQuery = async (ability: AppAbility, playId: string, action: Action, field?: string) => {
    const [clause] = abilities.getResourceConditionsForAbilities([ability], ResourceType.Play, action, field);
    const found = await db.client.play.findMany({ where: clause, select: { id: true } });

    return found.some(({ id }) => id === playId);
  };

  const loadPlay = (id: string) => db.client.play.findUniqueOrThrow({ where: { id }, include: CHECKED_ON_A_PLAY });

  /** What `who` may do with the play, as the letters of {@link RIGHTS}, or `–` for nothing. */
  const rightsOn = async (who: Person, playId: string): Promise<string> => {
    const ability = await abilityOf(who);
    const play = subject(ResourceType.Play, await loadPlay(playId));
    const held: string[] = [];

    for (const { letter, action, ...named } of RIGHTS) {
      const field = 'field' in named ? named.field : undefined;
      const [inQuery, onRow] = [await foundByQuery(ability, playId, action, field), ability.can(action, play, field)];

      if (inQuery || onRow) {
        held.push(inQuery === onRow ? letter : `${letter} (${inQuery ? 'query' : 'row'} only)`);
      }
    }

    return held.join(' ') || '–';
  };

  const joins = async (who: Person, playId: string, role: PlayRole = PlayRole.Player) =>
    (await abilityOf(who)).can(
      Action.create,
      subject(ResourceType.PlayPlayer, { userId: who.user.id, role, play: await loadPlay(playId) }),
    );

  it('gives each person what their place gives them, at each editing level', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const actors = {
      'recorded it': await person(),
      host: await person(),
      organizer: await person(),
      'event moderator': await person(),
      'accepted player': await person(),
      'named, not accepted': await person(),
      'participant, not on it': await person(),
      'chosen editor, not on it': await person(),
      'household owner': await person(),
      'member role, not on it': await person(),
      'household guest': await person(),
      'friend of an accepted player': await person(),
      'friend of someone named, not accepted': await person(),
      'friend of who recorded it': await person(),
      stranger: await person(),
    };

    await attend(db.client, eventId, actors.host.user.id, SystemRole.EventHost);
    await attend(db.client, eventId, actors.organizer.user.id, SystemRole.EventOrganizer);
    await attend(db.client, eventId, actors['event moderator'].user.id, SystemRole.EventModerator);
    for (const attendee of [
      actors['accepted player'],
      actors['named, not accepted'],
      actors['participant, not on it'],
      actors['chosen editor, not on it'],
    ]) {
      await attend(db.client, eventId, attendee.user.id, SystemRole.EventParticipant);
    }

    const householdId = await arrangeHousehold(db.client, [
      { userId: actors['household owner'].user.id, role: SystemRole.HouseholdOwner },
      { userId: actors['member role, not on it'].user.id, role: SystemRole.HouseholdMember },
      { userId: actors['household guest'].user.id, role: SystemRole.HouseholdGuest },
    ]);

    await befriend(db.client, actors['friend of an accepted player'], actors['accepted player']);
    await befriend(db.client, actors['named, not accepted'], actors['friend of someone named, not accepted']);
    await befriend(db.client, actors['friend of who recorded it'], actors['recorded it']);

    const play = (given: PlayArranged) =>
      arrangePlay(db.client, {
        recordedById: actors['recorded it'].user.id,
        editors: [actors['chosen editor, not on it'].user.id],
        people: [
          { userId: actors['accepted player'].user.id, accepted: true },
          { userId: actors['named, not accepted'].user.id, accepted: false },
        ],
        reach: Reach.Friends,
        ...given,
      });
    const atEvent = [occurrenceId];

    // The limited play is at Everyone with a Public reach, so only its limit
    // can refuse anyone.
    const plays = [
      await play({ sittings: atEvent, editing: PlayEditing.Players }),
      await play({ sittings: atEvent, editing: PlayEditing.Locked }),
      await play({ sittings: atEvent, editing: PlayEditing.Everyone }),
      await play({
        sittings: atEvent,
        editing: PlayEditing.Everyone,
        audienceLimited: true,
        reach: Reach.Public,
      }),
      await play({ householdId, editing: PlayEditing.Players }),
      await play({ editing: PlayEditing.Players }),
    ];

    const table: Record<string, string[]> = {};
    for (const [name, actor] of Object.entries(actors)) {
      table[name] = [];
      for (const playId of plays) {
        table[name].push(await rightsOn(actor, playId));
      }
    }

    // At the event: at Players, at Locked, at Everyone, limited. Then the
    // household's, and one at no event and in no household.
    // prettier-ignore
    expect(table).toEqual({
      'recorded it':                           ['R E A',   'R E A',   'R E A',   'R E A',   'R E A', 'R E A D'],
      host:                                    ['R E A D', 'R E A D', 'R E A D', 'R E A D', '–',     '–'],
      organizer:                               ['R E A',   'R E A',   'R E A',   'R E A',   '–',     '–'],
      'event moderator':                       ['R D',     'R D',     'R D',     '–',       '–',     '–'],
      'accepted player':                       ['R E',     'R',       'R E',     'R E',     'R E',   'R E'],
      'named, not accepted':                   ['R',       'R',       'R E',     'R',       'R',     'R'],
      'participant, not on it':                ['R',       'R',       'R E',     '–',       '–',     '–'],
      'chosen editor, not on it':              ['R E',     'R E',     'R E',     'R E',     '–',     '–'],
      'household owner':                       ['–',       '–',       '–',       '–',       'R E D', '–'],
      'member role, not on it':                ['–',       '–',       '–',       '–',       'R',     '–'],
      'household guest':                       ['–',       '–',       '–',       '–',       'R',     '–'],
      'friend of an accepted player':          ['R',       'R',       'R',       '–',       'R',     'R'],
      'friend of someone named, not accepted': ['–',       '–',       '–',       '–',       '–',     '–'],
      'friend of who recorded it':             ['–',       '–',       '–',       '–',       '–',     '–'],
      stranger:                                ['–',       '–',       '–',       '–',       '–',     '–'],
    });
  });

  it('keeps a play over two events readable at both, edited where it is now, and its access with its recorder', async () => {
    const [first, second] = [await arrangeEvent(db.client), await arrangeEvent(db.client)];
    const attendeeOf = async ({ eventId }: { eventId: string }, role: SystemRole) => {
      const who = await person();
      await attend(db.client, eventId, who.user.id, role);

      return who;
    };

    const [firstHost, firstParticipant] = [
      await attendeeOf(first, SystemRole.EventHost),
      await attendeeOf(first, SystemRole.EventParticipant),
    ];
    const [secondHost, secondParticipant] = [
      await attendeeOf(second, SystemRole.EventHost),
      await attendeeOf(second, SystemRole.EventParticipant),
    ];
    const recorder = await person();
    const playId = await arrangePlay(db.client, {
      recordedById: recorder.user.id,
      sittings: [first.occurrenceId, second.occurrenceId],
    });
    const rights = async () => ({
      'first host': await rightsOn(firstHost, playId),
      'first participant': await rightsOn(firstParticipant, playId),
      'second host': await rightsOn(secondHost, playId),
      'second participant': await rightsOn(secondParticipant, playId),
    });
    const whileRecorded = {
      'first host': 'R',
      'first participant': 'R',
      'second host': 'R E',
      'second participant': 'R',
    };

    expect(await rightsOn(recorder, playId)).toBe('R E A');
    expect(await rights()).toEqual(whileRecorded);

    // With its recorder gone, the event it is at now is all that is left to it.
    await db.client.user.delete({ where: { id: recorder.user.id } });

    expect(await rights()).toEqual({ ...whileRecorded, 'second host': 'R E A' });
  });

  it('keeps a limited household play to its owner, whatever its level and reach say', async () => {
    const [owner, member, guest, stranger] = [await person(), await person(), await person(), await person()];
    const householdId = await arrangeHousehold(db.client, [
      { userId: owner.user.id, role: SystemRole.HouseholdOwner },
      { userId: member.user.id, role: SystemRole.HouseholdMember },
      { userId: guest.user.id, role: SystemRole.HouseholdGuest },
    ]);
    // Someone recorded it, so its access is theirs and not the owner's.
    const recordedById = await arrangeUser(db.client);
    const open = { householdId, recordedById, editing: PlayEditing.Everyone, reach: Reach.Public };
    const rightsOf = async (playId: string) => ({
      owner: await rightsOn(owner, playId),
      member: await rightsOn(member, playId),
      guest: await rightsOn(guest, playId),
      stranger: await rightsOn(stranger, playId),
    });

    expect(await rightsOf(await arrangePlay(db.client, { ...open, audienceLimited: true }))).toEqual({
      owner: 'R E D',
      member: '–',
      guest: '–',
      stranger: '–',
    });

    // Control: the same play without the limit.
    expect(await rightsOf(await arrangePlay(db.client, open))).toEqual({
      owner: 'R E D',
      member: 'R E',
      guest: 'R',
      stranger: 'R',
    });
  });

  it('shows a stranger a Public play and lets them neither join nor edit it', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const [participant, stranger] = [await person(), await person()];
    await attend(db.client, eventId, participant.user.id, SystemRole.EventParticipant);
    const playId = await arrangePlay(db.client, { sittings: [occurrenceId], reach: Reach.Public });

    expect(await rightsOn(stranger, playId)).toBe('R');
    expect(await joins(stranger, playId)).toBe(false);
    expect(await joins(stranger, playId, PlayRole.Spectator)).toBe(false);

    // Control: someone at the event joins the same play.
    expect(await joins(participant, playId)).toBe(true);
  });

  it('gives a chosen editor who left the event nothing', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const editor = await person();
    const attendeeId = await attend(db.client, eventId, editor.user.id, SystemRole.EventParticipant);
    const playId = await arrangePlay(db.client, {
      sittings: [occurrenceId],
      editing: PlayEditing.Locked,
      editors: [editor.user.id],
    });
    expect(await rightsOn(editor, playId)).toBe('R E');

    await db.client.eventAttendee.delete({ where: { id: attendeeId } });

    expect(await rightsOn(editor, playId)).toBe('–');
    // The choice is still stored, and grants nothing alone.
    expect(await db.client.playEditor.count({ where: { playId, userId: editor.user.id } })).toBe(1);
  });

  it('takes a limited play from a chosen editor made a spectator or a guest of the event', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const editor = await person();
    const attendeeId = await attend(db.client, eventId, editor.user.id, SystemRole.EventParticipant);
    const playId = await arrangePlay(db.client, {
      sittings: [occurrenceId],
      audienceLimited: true,
      editors: [editor.user.id],
    });
    const asRole = async (name: SystemRole) => {
      await db.client.eventAttendeeRole.update({
        where: { eventAttendeeId: attendeeId },
        data: { role: { connect: { name } } },
      });

      return rightsOn(editor, playId);
    };

    expect(await rightsOn(editor, playId)).toBe('R E');
    expect(await asRole(SystemRole.EventSpectator)).toBe('–');
    expect(await asRole(SystemRole.EventGuest)).toBe('–');
    expect(await asRole(SystemRole.EventParticipant)).toBe('R E');
  });

  // Asked by query alone, here and below. On the row, these would need the
  // friendships of the players' friends, or their extended network, loaded too.
  describe('a reach past friends', () => {
    /** The rungs whose play `viewer` finds, of one play at each with `player` on it. */
    const rungsRead = async (viewer: Person, player: Person, accepted = true) => {
      const ability = await abilityOf(viewer);
      const read: Reach[] = [];

      for (const reach of Object.values(Reach)) {
        const playId = await arrangePlay(db.client, {
          people: [{ userId: player.user.id, accepted }],
          reach,
        });
        if (await foundByQuery(ability, playId, Action.read)) {
          read.push(reach);
        }
      }

      return read;
    };

    it("shows a friend of a player's friend a play at Friends of friends, until one blocks the other", async () => {
      const [player, between, viewer] = [await person(), await person(), await person()];
      await befriend(db.client, player, between);
      await befriend(db.client, between, viewer);

      expect(await rungsRead(viewer, player)).toEqual([Reach.FriendsOfFriends, Reach.Public]);
      // Being named on a play shows it to nobody's friends until it is accepted.
      expect(await rungsRead(viewer, player, false)).toEqual([Reach.Public]);

      await arrangeFriendship(db.client, player, viewer, FriendshipStatus.Blocked);

      expect(await rungsRead(viewer, player)).toEqual([Reach.Public]);
    });

    // The row is written straight to the table: no worker runs here to work it out.
    it('shows someone three steps from a player a play at Extended network, and not one at Friends of friends', async () => {
      const [player, viewer] = [await person(), await person()];
      await arrangeExtendedNetwork(db.client, player, viewer, 3);

      expect(await rungsRead(viewer, player)).toEqual([Reach.ExtendedNetwork, Reach.Public]);
      expect(await rungsRead(viewer, player, false)).toEqual([Reach.Public]);
    });
  });

  it('lets the household edit and join its play at Everyone away from an event, and not at one', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const [member, guest] = [await person(), await person()];
    const householdId = await arrangeHousehold(db.client, [
      { userId: member.user.id, role: SystemRole.HouseholdMember },
      { userId: guest.user.id, role: SystemRole.HouseholdGuest },
    ]);
    const open = { householdId, recordedById: await arrangeUser(db.client), editing: PlayEditing.Everyone };
    const away = await arrangePlay(db.client, open);
    // It began at home and is at the event now.
    const atEvent = await arrangePlay(db.client, { ...open, sittings: [null, occurrenceId] });

    expect([await rightsOn(member, away), await rightsOn(member, atEvent)]).toEqual(['R E', 'R']);
    expect([await rightsOn(guest, away), await rightsOn(guest, atEvent)]).toEqual(['R', 'R']);

    // Joining would make them its editors, so it stops at the event with them.
    expect([await joins(member, away), await joins(member, atEvent)]).toEqual([true, false]);
    expect([await joins(guest, away), await joins(guest, atEvent)]).toEqual([true, false]);

    // Nor does the event's host delete a play that wasn't only ever there, or
    // choose who sees it.
    const host = await person();
    await attend(db.client, eventId, host.user.id, SystemRole.EventHost);
    expect(await rightsOn(host, atEvent)).toBe('R E');
  });

  it('leaves a play to its accepted players once whoever recorded it is gone, unless an event has it', async () => {
    const { occurrenceId } = await arrangeEvent(db.client);
    const [accepted, named, recorder] = [await person(), await person(), await person()];
    const locked = {
      editing: PlayEditing.Locked,
      people: [{ userId: accepted.user.id, accepted: true }, { userId: named.user.id }],
      recordedById: recorder.user.id,
    };
    const alone = await arrangePlay(db.client, locked);
    const atEvent = await arrangePlay(db.client, { ...locked, sittings: [occurrenceId] });
    const rights = async () => ({
      'accepted, alone': await rightsOn(accepted, alone),
      'accepted, at the event': await rightsOn(accepted, atEvent),
      'named, alone': await rightsOn(named, alone),
    });

    expect(await rights()).toEqual({ 'accepted, alone': 'R', 'accepted, at the event': 'R', 'named, alone': 'R' });

    await db.client.user.delete({ where: { id: recorder.user.id } });

    expect(await rights()).toEqual({ 'accepted, alone': 'R E A', 'accepted, at the event': 'R', 'named, alone': 'R' });
  });

  it('leaves a household play whose recorder is gone to its owner, and to its accepted players while the household is deleted', async () => {
    const [owner, member, accepted, recorder] = [await person(), await person(), await person(), await person()];
    const householdId = await arrangeHousehold(db.client, [
      { userId: owner.user.id, role: SystemRole.HouseholdOwner },
      { userId: member.user.id, role: SystemRole.HouseholdMember },
    ]);
    const playId = await arrangePlay(db.client, {
      householdId,
      editing: PlayEditing.Locked,
      people: [{ userId: accepted.user.id, accepted: true }],
      recordedById: recorder.user.id,
    });
    const rights = async () => ({
      owner: await rightsOn(owner, playId),
      member: await rightsOn(member, playId),
      'accepted player': await rightsOn(accepted, playId),
    });
    const setDeleted = (deletedAt: Date | null) =>
      db.client.household.update({ where: { id: householdId }, data: { deletedAt } });

    expect(await rights()).toEqual({ owner: 'R E D', member: 'R', 'accepted player': 'R' });

    // Deleted while its recorder is here, the play is still theirs, and theirs
    // to edit and not to delete: the household can come back for it.
    await setDeleted(new Date());
    expect(await rightsOn(recorder, playId)).toBe('R E A');
    expect(await rights()).toEqual({ owner: '–', member: '–', 'accepted player': 'R' });

    await db.client.user.delete({ where: { id: recorder.user.id } });
    expect(await rights()).toEqual({ owner: '–', member: '–', 'accepted player': 'R E A' });

    await setDeleted(null);
    expect(await rights()).toEqual({ owner: 'R E A D', member: 'R', 'accepted player': 'R' });
  });

  it('counts a play as at no event once its event is deleted', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const [accepted, member] = [await person(), await person()];
    const householdId = await arrangeHousehold(db.client, [
      { userId: member.user.id, role: SystemRole.HouseholdMember },
    ]);
    const sittings = [occurrenceId];
    const locked = await arrangePlay(db.client, {
      sittings,
      editing: PlayEditing.Locked,
      people: [{ userId: accepted.user.id, accepted: true }],
    });
    const ofHousehold = await arrangePlay(db.client, { householdId, sittings, editing: PlayEditing.Everyone });
    const rights = async () => ({
      'accepted player, locked play nobody recorded': await rightsOn(accepted, locked),
      'member role, household play at Everyone': await rightsOn(member, ofHousehold),
      'member role joins it': await joins(member, ofHousehold),
    });

    expect(await rights()).toEqual({
      'accepted player, locked play nobody recorded': 'R',
      'member role, household play at Everyone': 'R',
      'member role joins it': false,
    });

    await db.client.event.update({ where: { id: eventId }, data: { deletedAt: new Date() } });

    expect(await rights()).toEqual({
      'accepted player, locked play nobody recorded': 'R E A',
      'member role, household play at Everyone': 'R E',
      'member role joins it': true,
    });
  });
});
