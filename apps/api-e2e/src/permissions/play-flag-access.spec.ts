import { Action, PlayEditing, PlayFlagStatus, PlayRole, ResourceType, SystemRole } from '@bge/database';
import type { AbilityService, AppAbility } from '@bge/permissions';
import { subject } from '@casl/ability';
import { arrangeEvent, arrangeFlag, arrangePlay, arrangeSignedInUser, attend } from '../database/play-fixtures';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { Person, Right } from './record-abilities';
import { abilityServiceOn, CHECKED_ON_A_PLAY, freshAbilityOf, lettersHeld } from './record-abilities';

/**
 * Who raises, reads and settles a play flag (#2012), over the seeded catalog and
 * a real database. Flags have no routes yet (#2123), so this asks the
 * permissions what the routes will ask them.
 *
 * Only raising a flag and reading your own are permissions on the flag. Reading
 * a play's other flags and settling one follow the edit right on the play, so
 * those are asked of the play, naming an edit field.
 */
describe('who a play flag is open to (#2012)', () => {
  let db: TestDatabase;
  let abilities: AbilityService;

  beforeAll(() => {
    db = createTestDatabase();
    abilities = abilityServiceOn(db);
  });

  afterAll(async () => {
    await db.close();
  });

  const RIGHTS: readonly Right[] = [
    { letter: 'R', action: Action.read },
    { letter: 'E', action: Action.update, field: 'status' },
    { letter: 'D', action: Action.delete },
  ];

  const person = (...also: SystemRole[]) => arrangeSignedInUser(db.client, [SystemRole.User, ...also]);
  const abilityOf = (who: Person) => freshAbilityOf(abilities, who);
  const loadPlay = (id: string) => db.client.play.findUniqueOrThrow({ where: { id }, include: CHECKED_ON_A_PLAY });

  /** Whether `who` may raise a flag on the play, as a create route will ask it. */
  const raises = async (who: Person, playId: string, named: { authorId?: string; status?: PlayFlagStatus } = {}) =>
    (await abilityOf(who)).can(
      Action.create,
      subject(ResourceType.PlayFlag, {
        authorId: who.user.id,
        play: await loadPlay(playId),
        playId,
        status: PlayFlagStatus.Open,
        text: 'The blue side had 42, not 24.',
        ...named,
      }),
    );

  /** Whether a query for the flags `ability` allows this on finds the flag. */
  const foundByQuery = async (ability: AppAbility, flagId: string, action: Action, field?: string) => {
    const [clause] = abilities.getResourceConditionsForAbilities([ability], ResourceType.PlayFlag, action, field);
    const found = await db.client.playFlag.findMany({ where: clause, select: { id: true } });

    return found.some(({ id }) => id === flagId);
  };

  /** What `who` may do with the flag itself, as the letters of {@link RIGHTS}, or `–` for nothing. */
  const rightsOn = async (who: Person, flagId: string): Promise<string> => {
    const ability = await abilityOf(who);
    const flag = subject(ResourceType.PlayFlag, await db.client.playFlag.findUniqueOrThrow({ where: { id: flagId } }));

    return lettersHeld(RIGHTS, async ({ action, field }) => ({
      inQuery: await foundByQuery(ability, flagId, action, field),
      onRow: ability.can(action, flag, field),
    }));
  };

  /** Whether `who` settles the play's flags and reads them all: whether they edit the play. */
  const settles = async (who: Person, playId: string) =>
    (await abilityOf(who)).can(Action.update, subject(ResourceType.Play, await loadPlay(playId)), 'status');

  it('lets everyone on a play raise one at every editing level, and nobody else', async () => {
    const { eventId, occurrenceId } = await arrangeEvent(db.client);
    const onIt = { accepted: await person(), 'not accepted': await person(), spectator: await person() };
    const participant = await person();
    await attend(db.client, eventId, participant.user.id, SystemRole.EventParticipant);
    const anonymous = await arrangeSignedInUser(db.client, [SystemRole.AnonymousUser]);

    for (const editing of Object.values(PlayEditing)) {
      const playId = await arrangePlay(db.client, {
        editing,
        people: [
          { userId: onIt.accepted.user.id, accepted: true },
          { userId: onIt['not accepted'].user.id },
          { userId: onIt.spectator.user.id, role: PlayRole.Spectator },
          { userId: anonymous.user.id, accepted: true },
        ],
        sittings: [occurrenceId],
      });
      const answers: Record<string, boolean> = {};
      for (const [name, who] of Object.entries({ ...onIt, participant, anonymous })) {
        answers[name] = await raises(who, playId);
      }

      expect({ editing, ...answers }).toEqual({
        editing,
        accepted: true,
        'not accepted': true,
        spectator: true,
        participant: false,
        anonymous: false,
      });
    }
  });

  it("lets nobody raise one in someone else's name, or one that is already settled", async () => {
    const [player, opponent] = [await person(), await person()];
    const playId = await arrangePlay(db.client, {
      people: [
        { userId: player.user.id, accepted: true },
        { userId: opponent.user.id, accepted: true },
      ],
    });

    expect(await raises(player, playId)).toBe(true);
    expect(await raises(player, playId, { authorId: opponent.user.id })).toBe(false);
    expect(await raises(player, playId, { status: PlayFlagStatus.Fixed })).toBe(false);
    expect(await raises(player, playId, { status: PlayFlagStatus.Dismissed })).toBe(false);
  });

  it('shows a flag on a locked play to whoever raised it, on the play or off it, and not to an opponent', async () => {
    const [author, opponent, recorder] = [await person(), await person(), await person()];
    const playId = await arrangePlay(db.client, {
      editing: PlayEditing.Locked,
      people: [
        { userId: author.user.id, accepted: true },
        { userId: opponent.user.id, accepted: true },
      ],
      recordedById: recorder.user.id,
    });
    const flagId = await arrangeFlag(db.client, { authorId: author.user.id, playId });

    // Nobody edits or deletes the flag itself, whoever raised it included.
    expect(await rightsOn(author, flagId)).toBe('R');
    expect(await rightsOn(opponent, flagId)).toBe('–');
    // Whoever edits the play reads its flags through the play, and settles them.
    expect(await rightsOn(recorder, flagId)).toBe('–');
    expect([await settles(author, playId), await settles(opponent, playId), await settles(recorder, playId)]).toEqual([
      false,
      false,
      true,
    ]);

    await db.client.playPlayer.delete({ where: { playId_userId: { playId, userId: author.user.id } } });

    expect(await rightsOn(author, flagId)).toBe('R');
    expect(await raises(author, playId)).toBe(false);
  });

  it('shows staff a flag, and lets them neither settle it nor raise one', async () => {
    const [author, admin, moderator] = [
      await person(),
      await person(SystemRole.Admin),
      await person(SystemRole.Moderator),
    ];
    const playId = await arrangePlay(db.client, { people: [{ userId: author.user.id, accepted: true }] });
    const flagId = await arrangeFlag(db.client, { authorId: author.user.id, playId });

    for (const staff of [admin, moderator]) {
      expect(await rightsOn(staff, flagId)).toBe('R');
      expect(await settles(staff, playId)).toBe(false);
      expect(await raises(staff, playId)).toBe(false);
    }
  });
});
