import type { PlayOutcome as Outcome } from '@bge/database';
import { PlayOutcome, PlayRole, PlayStatus } from '@bge/database';
import type { ResolvedOutcome } from '@bge/play';
import { defaultSides, OUTCOME_NOT_RECORDED, playDuration, resolvePlayerOutcome, resolveSideOutcomes } from '@bge/play';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlatformGame, day } from './play-fixtures';

/**
 * The plays #666 was designed around, stored and read back (#2007). Each is
 * written the way a create path will write it, then its outcomes are worked out
 * from the rows alone, so a game that needs a workaround shows up here.
 */

interface PersonGiven {
  eliminated?: boolean;
  name: string;
  outcome?: Outcome;
  role?: PlayRole;
}

interface SideGiven {
  name?: string;
  outcome?: Outcome;
  placement?: number;
  players: PersonGiven[];
  score?: number;
}

interface PlayGiven {
  /** People on no side. */
  notPlaying?: PersonGiven[];

  /** Everyone, when no sides are given: each person who played gets one. */
  people?: PersonGiven[];

  sides?: SideGiven[];

  /** Who was there, by name, for each sitting. Everyone, when left out. */
  sittings?: { date: string; durationMinutes?: number; present?: string[] }[];

  status?: PlayStatus;
  title: string;
}

const { Won, Lost, Drew } = PlayOutcome;
const workedOut = (outcome: Outcome): ResolvedOutcome => ({ outcome, stated: false });
const stated = (outcome: Outcome): ResolvedOutcome => ({ outcome, stated: true });

describe('plays, stored and read back (#2007)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const people = (...names: string[]): PersonGiven[] => names.map((name) => ({ name }));

  /** Records a play in one transaction. Its last sitting is the current one. */
  const record = async (given: PlayGiven): Promise<string> => {
    const { sittings = [{ date: '2026-12-19' }], status = PlayStatus.Completed, title, notPlaying = [] } = given;
    const everyone = (given.people ?? []).map((person) => ({ role: PlayRole.Player, ...person }));
    const sides: SideGiven[] = given.sides ?? defaultSides(everyone).map((players) => ({ players }));
    const offSides = [...notPlaying, ...everyone.filter(({ role }) => role !== PlayRole.Player)];
    const platformGameId = await arrangePlatformGame(db.client, title);

    return db.client.$transaction(async (tx) => {
      const { id: playId } = await tx.play.create({ data: { platformGameId, status } });
      const playerIds = new Map<string, string>();
      const place = async ({ name, ...person }: PersonGiven, sideId?: string) => {
        const { id } = await tx.playPlayer.create({ data: { playId, sideId, guestName: name, ...person } });
        playerIds.set(name, id);
      };

      for (const { players, ...side } of sides) {
        const { id } = await tx.playSide.create({ data: { playId, ...side } });
        for (const player of players) {
          await place(player, id);
        }
      }

      for (const person of offSides) {
        await place(person);
      }

      for (const { date, present = [...playerIds.keys()], ...sitting } of sittings) {
        const { id: sittingId } = await tx.playSitting.create({ data: { playId, date: day(date), ...sitting } });
        await tx.playPresence.createMany({
          data: present.map((name) => ({ playId, sittingId, playerId: playerIds.get(name) ?? name })),
        });
        await tx.play.update({ where: { id: playId }, data: { currentSittingId: sittingId } });
      }

      return playId;
    });
  };

  /** The play as stored, with each side's and each player's outcome by name. */
  const readBack = async (playId: string) => {
    const play = await db.client.play.findUniqueOrThrow({
      where: { id: playId },
      include: {
        currentSitting: true,
        players: true,
        sides: { include: { players: true } },
        sittings: { include: { presence: { include: { player: true } } }, orderBy: { date: 'asc' } },
      },
    });
    const outcomes = resolveSideOutcomes(play);

    return {
      play,
      players: Object.fromEntries(
        play.players.map((player) => [player.guestName, resolvePlayerOutcome(player, outcomes)]),
      ),
      sides: play.sides.map(({ id, name, players }) => ({
        name,
        outcome: outcomes.get(id),
        players: players.map(({ guestName }) => guestName).sort(),
      })),
    };
  };

  it('Catan: four sides of one, and the placements name the winner', async () => {
    const playId = await record({
      title: 'Catan',
      sides: [
        { players: people('Sam'), placement: 1, score: 10 },
        { players: people('Alex'), placement: 2, score: 8 },
        { players: people('Kim'), placement: 3, score: 7 },
        { players: people('Jo'), placement: 4, score: 5 },
      ],
    });

    const { players, sides } = await readBack(playId);

    expect(sides).toHaveLength(4);
    expect(players).toEqual({
      Sam: workedOut(Won),
      Alex: workedOut(Lost),
      Kim: workedOut(Lost),
      Jo: workedOut(Lost),
    });
  });

  it('a play sent without sides: one for each person who played, and no outcome is recorded', async () => {
    const playId = await record({
      title: 'Azul',
      people: [...people('Sam', 'Alex'), { name: 'Robin', role: PlayRole.Spectator }],
    });

    const { players, sides } = await readBack(playId);

    expect(sides.map((side) => side.players).sort()).toEqual([['Alex'], ['Sam']]);
    expect(players).toEqual({
      Sam: { outcome: OUTCOME_NOT_RECORDED, stated: false },
      Alex: { outcome: OUTCOME_NOT_RECORDED, stated: false },
      Robin: null,
    });
  });

  it('Codenames: two named sides with several players each', async () => {
    const playId = await record({
      title: 'Codenames',
      sides: [
        { name: 'Red', placement: 1, players: people('Sam', 'Alex') },
        { name: 'Blue', placement: 2, players: people('Kim', 'Jo') },
      ],
    });

    const { players, sides } = await readBack(playId);

    expect(sides).toEqual(
      expect.arrayContaining([
        { name: 'Red', outcome: workedOut(Won), players: ['Alex', 'Sam'] },
        { name: 'Blue', outcome: workedOut(Lost), players: ['Jo', 'Kim'] },
      ]),
    );
    expect(players).toMatchObject({ Alex: workedOut(Won), Jo: workedOut(Lost) });
  });

  it('Pandemic: everyone on one side, which won', async () => {
    const playId = await record({
      title: 'Pandemic',
      sides: [{ outcome: Won, players: people('Sam', 'Alex', 'Kim') }],
    });

    const { players, sides } = await readBack(playId);

    expect(sides).toHaveLength(1);
    expect(players).toEqual({ Sam: stated(Won), Alex: stated(Won), Kim: stated(Won) });
  });

  it('Bank Heist: the robbers won, one who was killed lost, and a killed officer changes nothing', async () => {
    const playId = await record({
      title: 'Bank Heist',
      sides: [
        {
          name: 'Robbers',
          placement: 1,
          players: [{ name: 'Sam' }, { eliminated: true, name: 'Alex', outcome: Lost }],
        },
        { name: 'Police', placement: 2, players: [{ name: 'Kim' }, { eliminated: true, name: 'Jo' }] },
      ],
      notPlaying: [{ name: 'Robin', role: PlayRole.GameMaster }],
    });

    const { play, players } = await readBack(playId);

    expect(players).toEqual({
      Sam: workedOut(Won),
      Alex: stated(Lost),
      Kim: workedOut(Lost),
      Jo: workedOut(Lost),
      Robin: null,
    });
    expect(
      play.players
        .filter(({ eliminated }) => eliminated)
        .map(({ guestName }) => guestName)
        .sort(),
    ).toEqual(['Alex', 'Jo']);
  });

  it('a winner who was eliminated follows their side', async () => {
    const playId = await record({
      title: 'Werewolf',
      sides: [
        { name: 'Village', outcome: Won, players: [{ eliminated: true, name: 'Sam' }, { name: 'Alex' }] },
        { name: 'Werewolves', outcome: Lost, players: people('Kim') },
      ],
    });

    expect((await readBack(playId)).players).toEqual({ Sam: stated(Won), Alex: stated(Won), Kim: stated(Lost) });
  });

  it('a draw: both sides drew, whatever their placements', async () => {
    const playId = await record({
      title: 'Chess',
      sides: [
        { outcome: Drew, placement: 1, players: people('Sam') },
        { outcome: Drew, placement: 1, players: people('Alex') },
      ],
    });

    expect((await readBack(playId)).players).toEqual({ Sam: stated(Drew), Alex: stated(Drew) });
  });

  it('one play over two sittings: its own dates and lengths, and who was at each', async () => {
    const playId = await record({
      title: 'Twilight Imperium',
      sides: [
        { placement: 1, players: people('Sam') },
        { placement: 2, players: people('Alex') },
      ],
      sittings: [
        { date: '2026-12-12', durationMinutes: 90, present: ['Sam'] },
        { date: '2026-12-19', durationMinutes: 45, present: ['Sam', 'Alex'] },
      ],
    });

    const { play } = await readBack(playId);

    expect(
      play.sittings.map(({ date, presence }) => ({
        date,
        present: presence.map(({ player }) => player.guestName).sort(),
      })),
    ).toEqual([
      { date: day('2026-12-12'), present: ['Sam'] },
      { date: day('2026-12-19'), present: ['Alex', 'Sam'] },
    ]);
    expect(play.currentSitting?.date).toEqual(day('2026-12-19'));
    expect(playDuration(play.sittings)).toBe(135);
  });

  it('a cooperative play corrected from a side each to one side', async () => {
    const playId = await record({ title: 'Hanabi', people: people('Sam', 'Alex', 'Kim', 'Jo') });
    const [together, ...emptied] = await db.client.playSide.findMany({ where: { playId }, select: { id: true } });

    await db.client.$transaction([
      db.client.playPlayer.updateMany({ where: { playId }, data: { sideId: together.id } }),
      db.client.playSide.deleteMany({ where: { id: { in: emptied.map(({ id }) => id) } } }),
      db.client.playSide.update({ where: { id: together.id }, data: { outcome: Won, score: 21 } }),
    ]);

    const { sides } = await readBack(playId);

    expect(emptied).toHaveLength(3);
    expect(sides).toEqual([{ name: null, outcome: stated(Won), players: ['Alex', 'Jo', 'Kim', 'Sam'] }]);
  });

  it('keeps a score of 0, one below 0 and one with a fraction, and tells them from no score', async () => {
    const scores = [0, -5, 12.5, undefined];
    const playId = await record({
      title: 'Hearts',
      sides: scores.map((score, index) => ({ name: `${index}`, players: people(`player ${index}`), score })),
    });

    const { play } = await readBack(playId);

    expect(Object.fromEntries(play.sides.map(({ name, score }) => [name, score]))).toEqual({
      0: 0,
      1: -5,
      2: 12.5,
      3: null,
    });
  });
});
