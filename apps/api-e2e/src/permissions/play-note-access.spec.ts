import { Action, PlayEditing, PlayNoteSharing, PlayRole, Reach, ResourceType, SystemRole } from '@bge/database';
import type { AbilityService, AppAbility } from '@bge/permissions';
import { makeNotesPrivate, sharingChangeWhere } from '@bge/play';
import { arrangeExtendedNetwork, befriend } from '@bge/testing-e2e';
import { subject } from '@casl/ability';
import {
  arrangeEvent,
  arrangeHousehold,
  arrangeNote,
  arrangePlay,
  arrangeSignedInUser,
  attend,
} from '../database/play-fixtures';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { Person, Right } from './record-abilities';
import { abilityServiceOn, CHECKED_ON_A_PLAY, freshAbilityOf, lettersHeld } from './record-abilities';

/**
 * Who reads, removes, writes and shares a play note (#2011), over the seeded
 * catalog and a real database. Notes have no routes yet (#2123), so this asks
 * the permissions what the routes will ask them, each question both of a query
 * and of the loaded row. A note they disagree about shows up in the cell.
 *
 * Every actor holds `User` beside whatever the test gives them, as a signed-in
 * user does, so a refusal is a refusal of everything they hold. The anonymous
 * user is the exception, and holds `AnonymousUser` alone.
 */

/** The rights on someone's note, by the letters the tables below use. */
const RIGHTS: readonly Right[] = [
  { letter: 'R', action: Action.read },
  { letter: 'D', action: Action.delete },
  { letter: 'E', action: Action.update, field: 'text' },
];

/** The sharing levels, in the order the tables list them. */
const LEVELS = [PlayNoteSharing.Private, PlayNoteSharing.Side, PlayNoteSharing.People, PlayNoteSharing.Audience];

/** What the conditions on a note read. */
const CHECKED_ON_A_NOTE = {
  play: { include: CHECKED_ON_A_PLAY },
  side: { include: { players: true } },
} as const;

/** Who a note is to be shared with. */
interface Sharing {
  readonly sharing: PlayNoteSharing;
  readonly sideId?: string;
}

describe('who a play note is open to (#2011)', () => {
  let db: TestDatabase;
  let abilities: AbilityService;

  beforeAll(() => {
    db = createTestDatabase();
    abilities = abilityServiceOn(db);
  });

  afterAll(async () => {
    await db.close();
  });

  const person = (...also: SystemRole[]) => arrangeSignedInUser(db.client, [SystemRole.User, ...also]);
  const abilityOf = (who: Person) => freshAbilityOf(abilities, who);

  const attendee = async (eventId: string, role: SystemRole): Promise<Person> => {
    const who = await person();
    await attend(db.client, eventId, who.user.id, role);

    return who;
  };

  const placeOf = (playId: string, { user }: Person) => ({ playId_userId: { playId, userId: user.id } });

  const sideOf = async (playId: string, who: Person): Promise<string> => {
    const { sideId } = await db.client.playPlayer.findUniqueOrThrow({ where: placeOf(playId, who) });
    if (!sideId) {
      throw new Error(`User ${who.user.id} is on no side of play ${playId}`);
    }

    return sideId;
  };

  const moveTo = (playId: string, who: Person, sideId: string) =>
    db.client.playPlayer.update({ where: placeOf(playId, who), data: { sideId } });

  /** `author`'s notes on the play, one at each of {@link LEVELS}, the second shared with the side they are on. */
  const notesOn = async (playId: string, author: Person): Promise<string[]> => {
    const sideId = await sideOf(playId, author);
    const notes: string[] = [];

    for (const sharing of LEVELS) {
      notes.push(
        await arrangeNote(db.client, {
          authorId: author.user.id,
          playId,
          sharing,
          ...(sharing === PlayNoteSharing.Side && { sideId }),
        }),
      );
    }

    return notes;
  };

  const loadNote = (id: string) => db.client.playNote.findUniqueOrThrow({ where: { id }, include: CHECKED_ON_A_NOTE });

  /** Whether a query for the notes `ability` allows this on finds the note. */
  const foundByQuery = async (ability: AppAbility, noteId: string, action: Action, field?: string) => {
    const [clause] = abilities.getResourceConditionsForAbilities([ability], ResourceType.PlayNote, action, field);
    const found = await db.client.playNote.findMany({ where: clause, select: { id: true } });

    return found.some(({ id }) => id === noteId);
  };

  /** What `who` may do with each note, as the letters of {@link RIGHTS}, or `–` for nothing. */
  const rightsOn = async (who: Person, noteIds: readonly string[]): Promise<string[]> => {
    const ability = await abilityOf(who);
    const cells: string[] = [];

    for (const noteId of noteIds) {
      const note = subject(ResourceType.PlayNote, await loadNote(noteId));

      cells.push(
        await lettersHeld(RIGHTS, async ({ action, field }) => ({
          inQuery: await foundByQuery(ability, noteId, action, field),
          onRow: ability.can(action, note, field),
        })),
      );
    }

    return cells;
  };

  const tableOf = async (actors: Record<string, Person>, noteIds: readonly string[]) => {
    const table: Record<string, string[]> = {};
    for (const [name, actor] of Object.entries(actors)) {
      table[name] = await rightsOn(actor, noteIds);
    }

    return table;
  };

  const loadSide = (sideId?: string) =>
    sideId ? db.client.playSide.findUniqueOrThrow({ where: { id: sideId }, include: { players: true } }) : null;

  /** Whether `who` may write a note on the play, as a create route will ask it. */
  const writes = async (
    who: Person,
    playId: string,
    { sharing, sideId }: Sharing = { sharing: PlayNoteSharing.Private },
    authorId = who.user.id,
  ) => {
    const play = await db.client.play.findUniqueOrThrow({ where: { id: playId }, include: CHECKED_ON_A_PLAY });

    return (await abilityOf(who)).can(
      Action.create,
      subject(ResourceType.PlayNote, {
        authorId,
        platformGameId: play.platformGameId,
        play,
        playId,
        sharing,
        side: await loadSide(sideId),
        sideId: sideId ?? null,
        text: 'Try the other door next time.',
      }),
    );
  };

  /**
   * Shares `who`'s note as a route will: the permission, asked of the note as it
   * will be, and then the write's own `where`. Both have to allow it, and the
   * answer says what each said.
   */
  const shares = async (who: Person, noteId: string, { sharing, sideId }: Sharing) => {
    const ability = await abilityOf(who);
    const asItWillBe = subject(ResourceType.PlayNote, {
      ...(await loadNote(noteId)),
      sharing,
      side: await loadSide(sideId),
      sideId: sideId ?? null,
    });
    const permitted =
      ability.can(Action.update, asItWillBe, 'sharing') && ability.can(Action.update, asItWillBe, 'sideId');
    const where = { id: noteId, ...sharingChangeWhere(who.user.id, sharing) };

    if (!permitted) {
      return { permitted, written: false, matched: (await db.client.playNote.count({ where })) === 1 };
    }

    const { count } = await db.client.playNote.updateMany({ where, data: { sharing, sideId: sideId ?? null } });

    return { permitted, written: count === 1, matched: count === 1 };
  };

  const SHARED = { permitted: true, written: true, matched: true };

  it('gives each person what their place gives them, at each sharing level', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const actors = {
      author: await person(),
      'same side': await person(),
      opponent: await person(),
      'opponent who hosts': await attendee(eventId, SystemRole.EventHost),
      'spectator on the play': await person(),
      'recorded it': await person(),
      host: await attendee(eventId, SystemRole.EventHost),
      organizer: await attendee(eventId, SystemRole.EventOrganizer),
      'event moderator': await attendee(eventId, SystemRole.EventModerator),
      'chosen editor': await attendee(eventId, SystemRole.EventParticipant),
      'participant, not on it': await attendee(eventId, SystemRole.EventParticipant),
      'friend of an accepted player': await person(),
      stranger: await person(),
      Owner: await person(SystemRole.Owner),
      Admin: await person(SystemRole.Admin),
      Moderator: await person(SystemRole.Moderator),
    };
    const playId = await arrangePlay(db.client, {
      editors: [actors['chosen editor'].user.id],
      people: [
        { userId: actors.author.user.id, accepted: true },
        { userId: actors['same side'].user.id },
        { userId: actors.opponent.user.id },
        { userId: actors['opponent who hosts'].user.id },
        { userId: actors['spectator on the play'].user.id, role: PlayRole.Spectator },
      ],
      reach: Reach.Friends,
      recordedById: actors['recorded it'].user.id,
      sittings: [occurrenceId],
    });
    await moveTo(playId, actors['same side'], await sideOf(playId, actors.author));
    await befriend(db.client, actors['friend of an accepted player'], actors.author);

    const table = await tableOf(actors, await notesOn(playId, actors.author));

    // Private, Side, People, Audience.
    // prettier-ignore
    expect(table).toEqual({
      author:                         ['R D E', 'R D E', 'R D E', 'R D E'],
      'same side':                    ['–',   'R',   'R',   'R'],
      opponent:                       ['–',   '–',   'R',   'R'],
      'opponent who hosts':           ['–',   '–',   'R D', 'R D'],
      'spectator on the play':        ['–',   '–',   'R',   'R'],
      'recorded it':                  ['–',   '–',   'R D', 'R D'],
      host:                           ['–',   '–',   'R D', 'R D'],
      organizer:                      ['–',   '–',   'R D', 'R D'],
      'event moderator':              ['–',   '–',   '–',   'R D'],
      'chosen editor':                ['–',   '–',   'R',   'R'],
      'participant, not on it':       ['–',   '–',   '–',   'R'],
      'friend of an accepted player': ['–',   '–',   '–',   'R'],
      stranger:                       ['–',   '–',   '–',   '–'],
      Owner:                          ['–',   'R D', 'R D', 'R D'],
      Admin:                          ['–',   'R D', 'R D', 'R D'],
      Moderator:                      ['–',   'R D', 'R D', 'R D'],
    });
  });

  it('closes a note shared with the audience to whoever a limit keeps from the play', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const [author, opponent, friend] = [await person(), await person(), await person()];
    await befriend(db.client, friend, author);
    const playId = await arrangePlay(db.client, {
      people: [{ userId: author.user.id, accepted: true }, { userId: opponent.user.id }],
      reach: Reach.Friends,
      sittings: [occurrenceId],
    });
    const [, , , audience] = await notesOn(playId, author);
    const actors = {
      host: await attendee(eventId, SystemRole.EventHost),
      opponent,
      participant: await attendee(eventId, SystemRole.EventParticipant),
      'event moderator': await attendee(eventId, SystemRole.EventModerator),
      friend,
    };

    expect(await tableOf(actors, [audience])).toEqual({
      host: ['R D'],
      opponent: ['R'],
      participant: ['R'],
      'event moderator': ['R D'],
      friend: ['R'],
    });

    await db.client.play.update({ where: { id: playId }, data: { audienceLimited: true } });

    expect(await tableOf(actors, [audience])).toEqual({
      host: ['R D'],
      opponent: ['R'],
      participant: ['–'],
      'event moderator': ['–'],
      friend: ['–'],
    });
  });

  it("opens the notes on a household's play to its roles, and their removal to its owners", async () => {
    const [author, owner, member, guest] = [await person(), await person(), await person(), await person()];
    const householdId = await arrangeHousehold(db.client, [
      { userId: owner.user.id, role: SystemRole.HouseholdOwner },
      { userId: member.user.id, role: SystemRole.HouseholdMember },
      { userId: guest.user.id, role: SystemRole.HouseholdGuest },
    ]);
    const playId = await arrangePlay(db.client, {
      householdId,
      people: [{ userId: author.user.id, accepted: true }],
    });

    expect(await tableOf({ owner, member, guest }, await notesOn(playId, author))).toEqual({
      owner: ['–', '–', 'R D', 'R D'],
      member: ['–', '–', '–', 'R'],
      guest: ['–', '–', '–', 'R'],
    });
  });

  // Deleting either keeps the note and its `sharing`, so what closes it is the
  // conditions, and for the elevated users the denial.
  it('leaves a note to its author alone once the play is deleted, or the side it was shared with', async () => {
    const [author, teammate, owner, admin] = [
      await person(),
      await person(),
      await person(SystemRole.Owner),
      await person(SystemRole.Admin),
    ];
    const people = [{ userId: author.user.id, accepted: true }, { userId: teammate.user.id }];
    const actors = { author, teammate, owner, admin };
    const alone = (cells: number) => ({
      author: Array(cells).fill('R D E'),
      teammate: Array(cells).fill('–'),
      owner: Array(cells).fill('–'),
      admin: Array(cells).fill('–'),
    });

    const deletedPlay = await arrangePlay(db.client, { people, reach: Reach.Public, recordedById: teammate.user.id });
    await moveTo(deletedPlay, teammate, await sideOf(deletedPlay, author));
    const notes = await notesOn(deletedPlay, author);
    // Control: shared with them while the play is there.
    expect(await rightsOn(teammate, notes)).toEqual(['–', 'R', 'R D', 'R D']);

    await db.client.play.delete({ where: { id: deletedPlay } });

    expect(await tableOf(actors, notes)).toEqual(alone(4));

    // A side with players on it can't be deleted, so they move off it first.
    const playId = await arrangePlay(db.client, { people });
    const [side, elsewhere] = [await sideOf(playId, author), await sideOf(playId, teammate)];
    const [, shared] = await notesOn(playId, author);
    await moveTo(playId, author, elsewhere);
    await db.client.playSide.delete({ where: { id: side } });

    expect(await tableOf(actors, [shared])).toEqual(alone(1));
  });

  it('keeps a note with the side it was shared with when its author moves to another', async () => {
    const [author, oldTeammate, newTeammate] = [await person(), await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [
        { userId: author.user.id, accepted: true },
        { userId: oldTeammate.user.id },
        { userId: newTeammate.user.id },
      ],
    });
    await moveTo(playId, oldTeammate, await sideOf(playId, author));
    const [, shared] = await notesOn(playId, author);

    await moveTo(playId, author, await sideOf(playId, newTeammate));

    expect(await tableOf({ author, oldTeammate, newTeammate }, [shared])).toEqual({
      author: ['R D E'],
      oldTeammate: ['R'],
      newTeammate: ['–'],
    });
  });

  // `update:play_note:sharing` refuses the note as it is stored here, which is
  // why it is asked of the note as it will be (#2123).
  it('lets an author take back or share again a note shared with a side they left, or with one that is gone', async () => {
    const [author, opponent] = [await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [{ userId: author.user.id }, { userId: opponent.user.id }],
    });
    const [oldSide, newSide] = [await sideOf(playId, author), await sideOf(playId, opponent)];
    const sharedWithOldSide = () =>
      arrangeNote(db.client, { authorId: author.user.id, playId, sharing: PlayNoteSharing.Side, sideId: oldSide });
    const next: readonly Sharing[] = [
      { sharing: PlayNoteSharing.Private },
      { sharing: PlayNoteSharing.People },
      { sharing: PlayNoteSharing.Side, sideId: newSide },
    ];
    const [leftSide, goneSide] = [
      await Promise.all(next.map(sharedWithOldSide)),
      await Promise.all(next.map(sharedWithOldSide)),
    ];
    const shareEach = async (notes: readonly string[]) => {
      const answers = [];
      for (const [index, noteId] of notes.entries()) {
        answers.push(await shares(author, noteId, next[index]));
      }

      return answers;
    };

    await moveTo(playId, author, newSide);
    expect(await shareEach(leftSide)).toEqual([SHARED, SHARED, SHARED]);

    await db.client.playSide.delete({ where: { id: oldSide } });
    expect(await shareEach(goneSide)).toEqual([SHARED, SHARED, SHARED]);

    for (const notes of [leftSide, goneSide]) {
      const stored = await Promise.all(notes.map(loadNote));

      expect(stored.map(({ sharing, sideId }) => ({ sharing, sideId }))).toEqual([
        { sharing: PlayNoteSharing.Private, sideId: null },
        { sharing: PlayNoteSharing.People, sideId: null },
        { sharing: PlayNoteSharing.Side, sideId: newSide },
      ]);
    }
  });

  it('leaves someone taken off the play their notes, private, and no way to share one', async () => {
    const [author, teammate] = [await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [{ userId: author.user.id, accepted: true }, { userId: teammate.user.id }],
    });
    const sideId = await sideOf(playId, teammate);
    await moveTo(playId, author, sideId);
    const notes = await notesOn(playId, author);

    await db.client.$transaction(async (tx) => {
      await makeNotesPrivate(tx, { playId, userId: author.user.id });
      await tx.playPlayer.delete({ where: placeOf(playId, author) });
    });

    expect(await rightsOn(author, notes)).toEqual(['R D E', 'R D E', 'R D E', 'R D E']);
    expect(await rightsOn(teammate, notes)).toEqual(['–', '–', '–', '–']);

    const refused = { permitted: false, written: false, matched: false };
    for (const next of [
      { sharing: PlayNoteSharing.People },
      { sharing: PlayNoteSharing.Audience },
      { sharing: PlayNoteSharing.Side, sideId },
    ]) {
      expect({ ...next, answer: await shares(author, notes[0], next) }).toEqual({ ...next, answer: refused });
    }

    // Making one private needs no place on the play.
    expect(await shares(author, notes[0], { sharing: PlayNoteSharing.Private })).toEqual(SHARED);
  });

  it('leaves the notes on a play over two events to its recorder, and then to the event it is at now', async () => {
    const [first, second] = [await arrangeEvent(db.client), await arrangeEvent(db.client)];
    const [author, recorder] = [await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [{ userId: author.user.id, accepted: true }],
      recordedById: recorder.user.id,
      sittings: [first.occurrenceId, second.occurrenceId],
    });
    const [, , people, audience] = await notesOn(playId, author);
    const actors = {
      'first host': await attendee(first.eventId, SystemRole.EventHost),
      'first participant': await attendee(first.eventId, SystemRole.EventParticipant),
      'second host': await attendee(second.eventId, SystemRole.EventHost),
      'second participant': await attendee(second.eventId, SystemRole.EventParticipant),
    };
    const whileRecorded = {
      'first host': ['–', 'R D'],
      'first participant': ['–', 'R'],
      'second host': ['R', 'R D'],
      'second participant': ['–', 'R'],
    };

    expect(await tableOf(actors, [people, audience])).toEqual(whileRecorded);

    await db.client.user.delete({ where: { id: recorder.user.id } });

    expect(await tableOf(actors, [people, audience])).toEqual({ ...whileRecorded, 'second host': ['R D', 'R D'] });
  });

  it('leaves the notes on a play of its own to its accepted players once its recorder is gone', async () => {
    const [author, recorder] = [await person(), await person()];
    const actors = { 'accepted player': await person(), 'named, not accepted': await person() };
    const playId = await arrangePlay(db.client, {
      people: [
        { userId: author.user.id, accepted: true },
        { userId: actors['accepted player'].user.id, accepted: true },
        { userId: actors['named, not accepted'].user.id },
      ],
      recordedById: recorder.user.id,
    });
    const notes = await notesOn(playId, author);
    const whileRecorded = {
      'accepted player': ['–', '–', 'R', 'R'],
      'named, not accepted': ['–', '–', 'R', 'R'],
    };

    expect(await tableOf(actors, notes)).toEqual(whileRecorded);

    await db.client.user.delete({ where: { id: recorder.user.id } });

    // Never an opponent's note to their own side.
    expect(await tableOf(actors, notes)).toEqual({ ...whileRecorded, 'accepted player': ['–', '–', 'R D', 'R D'] });
  });

  // Asked by query alone: on the row, a reach past friends would need the
  // friendships of the players' friends, or their extended network, loaded too.
  describe('through the reach of the play', () => {
    /** The levels `viewer` finds a note at, for each reach where they find any. */
    const levelsReadByReach = async (viewer: Person, author: Person) => {
      const ability = await abilityOf(viewer);
      const read: Partial<Record<Reach, PlayNoteSharing[]>> = {};

      for (const reach of Object.values(Reach)) {
        const playId = await arrangePlay(db.client, { people: [{ userId: author.user.id, accepted: true }], reach });

        for (const [index, noteId] of (await notesOn(playId, author)).entries()) {
          if (await foundByQuery(ability, noteId, Action.read)) {
            (read[reach] ??= []).push(LEVELS[index]);
          }
        }
      }

      return read;
    };

    const audience = [PlayNoteSharing.Audience];

    it('shows a stranger the notes shared with the audience of a Public play, and no others', async () => {
      expect(await levelsReadByReach(await person(), await person())).toEqual({ Public: audience });
    });

    it("shows them to a friend of a player's friend at Friends of friends", async () => {
      const [author, between, viewer] = [await person(), await person(), await person()];
      await befriend(db.client, author, between);
      await befriend(db.client, between, viewer);

      expect(await levelsReadByReach(viewer, author)).toEqual({ FriendsOfFriends: audience, Public: audience });
    });

    // The row is written straight to the table: no worker runs here to work it out.
    it('shows them to someone three steps from a player at Extended network', async () => {
      const [author, viewer] = [await person(), await person()];
      await arrangeExtendedNetwork(db.client, author, viewer, 3);

      expect(await levelsReadByReach(viewer, author)).toEqual({ ExtendedNetwork: audience, Public: audience });
    });
  });

  it('lets everyone on a locked play write a note, and nobody else', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const onIt = { accepted: await person(), 'not accepted': await person(), spectator: await person() };
    const notOnIt = {
      host: await attendee(eventId, SystemRole.EventHost),
      participant: await attendee(eventId, SystemRole.EventParticipant),
      'who recorded it': await person(),
      Admin: await person(SystemRole.Admin),
    };
    const playId = await arrangePlay(db.client, {
      editing: PlayEditing.Locked,
      people: [
        { userId: onIt.accepted.user.id, accepted: true },
        { userId: onIt['not accepted'].user.id },
        { userId: onIt.spectator.user.id, role: PlayRole.Spectator },
      ],
      recordedById: notOnIt['who recorded it'].user.id,
      sittings: [occurrenceId],
    });
    const open = [PlayNoteSharing.Private, PlayNoteSharing.People, PlayNoteSharing.Audience];
    const levelsWritten = async (who: Person) => {
      const written: PlayNoteSharing[] = [];
      for (const sharing of open) {
        if (await writes(who, playId, { sharing })) {
          written.push(sharing);
        }
      }

      return written;
    };

    for (const [name, who] of Object.entries(onIt)) {
      expect({ name, levels: await levelsWritten(who) }).toEqual({ name, levels: open });
    }

    for (const [name, who] of Object.entries(notOnIt)) {
      expect({ name, levels: await levelsWritten(who) }).toEqual({ name, levels: [] });
    }

    // Nor in someone else's name.
    expect(await writes(onIt.accepted, playId, { sharing: PlayNoteSharing.Private }, onIt.spectator.user.id)).toBe(
      false,
    );
  });

  // The Owner holds `manage:all`, so what stops them is the ability factory's
  // denial. The tables above hold that they can't edit one.
  it("lets no elevated user write a note in someone else's name, or change who theirs is shared with", async () => {
    const author = await person();
    const playId = await arrangePlay(db.client, { people: [{ userId: author.user.id, accepted: true }] });
    const noteId = await arrangeNote(db.client, {
      authorId: author.user.id,
      playId,
      sharing: PlayNoteSharing.People,
    });
    const [next, unmatched] = [
      { sharing: PlayNoteSharing.Audience },
      { permitted: false, written: false, matched: false },
    ];

    for (const role of [SystemRole.Owner, SystemRole.Admin, SystemRole.Moderator]) {
      const who = await person(role);
      const ability = await abilityOf(who);

      expect({
        role,
        writes: await writes(who, playId, { sharing: PlayNoteSharing.People }, author.user.id),
        shares: await shares(who, noteId, next),
        sharesByQuery: await foundByQuery(ability, noteId, Action.update, 'sharing'),
      }).toEqual({ role, writes: false, shares: unmatched, sharesByQuery: false });
    }

    // Control: the author may do both.
    expect(await writes(author, playId, { sharing: PlayNoteSharing.People })).toBe(true);
    expect(await shares(author, noteId, next)).toEqual(SHARED);
  });

  it("refuses to share a note with a side its author isn't on", async () => {
    const [author, opponent, spectator] = [await person(), await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [
        { userId: author.user.id, accepted: true },
        { userId: opponent.user.id },
        { userId: spectator.user.id, role: PlayRole.Spectator },
      ],
    });
    const [own, other] = [await sideOf(playId, author), await sideOf(playId, opponent)];
    const withSide = (sideId: string) => ({ sharing: PlayNoteSharing.Side, sideId });

    expect([await writes(author, playId, withSide(own)), await writes(author, playId, withSide(other))]).toEqual([
      true,
      false,
    ]);
    expect([await writes(spectator, playId, withSide(own)), await writes(spectator, playId, withSide(other))]).toEqual([
      false,
      false,
    ]);

    const [mine, theirs] = [
      await arrangeNote(db.client, { authorId: author.user.id, playId }),
      await arrangeNote(db.client, { authorId: spectator.user.id, playId }),
    ];

    expect(await shares(author, mine, withSide(own))).toEqual(SHARED);
    // The write's own `where` asks only for a place on the play, so the side is
    // the permission's to refuse.
    for (const answer of [
      await shares(author, mine, withSide(other)),
      await shares(spectator, theirs, withSide(own)),
      await shares(spectator, theirs, withSide(other)),
    ]) {
      expect(answer).toEqual({ permitted: false, written: false, matched: true });
    }
  });

  it('gives an anonymous user on the play no note to write, and none to read', async () => {
    const [anonymous, author] = [await arrangeSignedInUser(db.client, [SystemRole.AnonymousUser]), await person()];
    const playId = await arrangePlay(db.client, {
      people: [
        { userId: anonymous.user.id, accepted: true },
        { userId: author.user.id, accepted: true },
      ],
      reach: Reach.Public,
    });

    expect(await writes(anonymous, playId)).toBe(false);
    expect(await rightsOn(anonymous, await notesOn(playId, author))).toEqual(['–', '–', '–', '–']);
    // Control: the place is enough for someone signed in.
    expect(await writes(author, playId)).toBe(true);
  });
});
