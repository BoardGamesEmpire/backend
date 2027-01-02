import type { PlayOutcome as Outcome } from '@bge/database';
import { PlayOutcome, PlayScoreMeasure, PlayStatus } from '@bge/database';
import { OUTCOME_NOT_RECORDED, resolveSideOutcomes, scoreTotals } from '@bge/play';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlatformGame, day } from './play-fixtures';

/**
 * The plays a score by round, category and player was designed around, stored
 * and read back (#2009). Each is written the way a create path will write it,
 * then its totals are worked out from the rows alone, so a game that needs a
 * workaround shows up here.
 */

interface SideGiven {
  name: string;
  outcome?: Outcome;
  placement?: number;
  players: string[];
  score?: number;
}

interface PlayGiven {
  categories?: string[];

  /** Each round's sitting, by its place in `sittings`, in the order the rounds were played. */
  rounds?: number[];

  sides: SideGiven[];

  /** The day of each sitting. The last is the current one. */
  sittings?: string[];

  status?: PlayStatus;
  title: string;
}

/** A play's rows by the names the test gave them. */
interface Recorded {
  categories: Map<string, string>;
  players: Map<string, string>;
  playId: string;

  /** By number, from 1. */
  rounds: Map<number, string>;

  sides: Map<string, string>;
}

/** One score part, naming its side, player and category by name and its round by number. */
interface PartGiven {
  category?: string;
  measure?: PlayScoreMeasure;
  player?: string;
  round?: number;
  side: string;
  value: number;
}

const { Won, Lost } = PlayOutcome;

describe('scores by round, category and player, stored and read back (#2009)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** Records a play in one transaction, with its rounds numbered from 1 in the order given. */
  const record = async (given: PlayGiven): Promise<Recorded> => {
    const { categories = [], rounds = [], sittings = ['2026-12-19'], status = PlayStatus.Completed, title } = given;
    const platformGameId = await arrangePlatformGame(db.client, title);

    return db.client.$transaction(async (tx) => {
      const { id: playId } = await tx.play.create({ data: { platformGameId, status } });
      const recorded: Recorded = {
        categories: new Map(),
        playId,
        players: new Map(),
        rounds: new Map(),
        sides: new Map(),
      };

      for (const { players, ...side } of given.sides) {
        const { id: sideId } = await tx.playSide.create({ data: { playId, ...side } });
        recorded.sides.set(side.name, sideId);

        for (const guestName of players) {
          const { id } = await tx.playPlayer.create({ data: { playId, sideId, guestName } });
          recorded.players.set(guestName, id);
        }
      }

      const sittingIds: string[] = [];
      for (const date of sittings) {
        const { id } = await tx.playSitting.create({ data: { playId, date: day(date) } });
        await tx.play.update({ where: { id: playId }, data: { currentSittingId: id } });
        sittingIds.push(id);
      }

      for (const [index, sitting] of rounds.entries()) {
        const number = index + 1;
        const { id } = await tx.playRound.create({ data: { playId, number, sittingId: sittingIds[sitting] } });
        recorded.rounds.set(number, id);
      }

      for (const [position, name] of categories.entries()) {
        const { id } = await tx.playScoreCategory.create({ data: { playId, name, position } });
        recorded.categories.set(name, id);
      }

      return recorded;
    });
  };

  /** The id a test's name stands for. A name that was never recorded fails here, not as a missing column. */
  const idOf = <Name>(ids: Map<Name, string>, name: Name): string => {
    const id = ids.get(name);
    if (id === undefined) {
      throw new Error(`Nothing was recorded as ${String(name)}`);
    }

    return id;
  };

  const score = async (recorded: Recorded, parts: PartGiven[]): Promise<void> => {
    await db.client.playScorePart.createMany({
      data: parts.map(({ category, player, round, side, ...part }) => ({
        playId: recorded.playId,
        sideId: idOf(recorded.sides, side),
        playerId: player === undefined ? undefined : idOf(recorded.players, player),
        roundId: round === undefined ? undefined : idOf(recorded.rounds, round),
        categoryId: category === undefined ? undefined : idOf(recorded.categories, category),
        ...part,
      })),
    });
  };

  /** The play as stored, with each side's totals and outcome by the side's name. */
  const readBack = async (playId: string) => {
    const play = await db.client.play.findUniqueOrThrow({
      where: { id: playId },
      include: {
        rounds: { include: { results: { include: { side: true } }, sitting: true }, orderBy: { number: 'asc' } },
        scoreParts: true,
        sides: { include: { players: true } },
      },
    });
    const totals = scoreTotals(play.sides, play.scoreParts);
    const outcomes = resolveSideOutcomes(play);

    return {
      outcomes: Object.fromEntries(play.sides.map(({ id, name }) => [name, outcomes.get(id)])),
      play,
      totals: Object.fromEntries(play.sides.map(({ id, name }) => [name, totals.get(id)])),
    };
  };

  it('a paused play: its rounds carry on into the next sitting, and it has a total before it has a final score', async () => {
    const recorded = await record({
      title: 'Twilight Imperium',
      status: PlayStatus.Paused,
      sides: [
        { name: 'Sam', players: ['Sam'] },
        { name: 'Alex', players: ['Alex'] },
      ],
      sittings: ['2026-12-12', '2026-12-19'],
      rounds: [0, 0, 1],
    });
    await score(recorded, [
      { side: 'Sam', round: 1, value: 2 },
      { side: 'Sam', round: 2, value: 3 },
      { side: 'Sam', round: 3, value: 1 },
      { side: 'Alex', round: 1, value: 1 },
      { side: 'Alex', round: 3, value: 4 },
    ]);

    const { outcomes, play, totals } = await readBack(recorded.playId);

    expect(play.rounds.map(({ number, sitting }) => [number, sitting?.date])).toEqual([
      [1, day('2026-12-12')],
      [2, day('2026-12-12')],
      [3, day('2026-12-19')],
    ]);
    expect(totals).toEqual({
      Sam: { agrees: null, score: 6, time: null },
      Alex: { agrees: null, score: 5, time: null },
    });
    expect(outcomes).toEqual({
      Sam: { outcome: OUTCOME_NOT_RECORDED, stated: false },
      Alex: { outcome: OUTCOME_NOT_RECORDED, stated: false },
    });
  });

  it('a player who changes sides: what they scored stays with the side it was scored for', async () => {
    const recorded = await record({
      title: 'Bang!',
      sides: [
        { name: 'Red', players: ['Sam', 'Alex'], score: 10 },
        { name: 'Blue', players: ['Kim'], score: 5 },
      ],
      rounds: [0, 0],
    });
    await score(recorded, [
      { side: 'Red', player: 'Sam', round: 1, value: 10 },
      { side: 'Blue', player: 'Sam', round: 2, value: 5 },
    ]);

    await db.client.playPlayer.update({
      where: { id: idOf(recorded.players, 'Sam') },
      data: { sideId: idOf(recorded.sides, 'Blue') },
    });

    const { play, totals } = await readBack(recorded.playId);

    expect(
      play.sides
        .find(({ name }) => name === 'Blue')
        ?.players.map(({ guestName }) => guestName)
        .sort(),
    ).toEqual(['Kim', 'Sam']);
    expect(totals).toEqual({
      Red: { agrees: true, score: 10, time: null },
      Blue: { agrees: true, score: 5, time: null },
    });
  });

  it('a timed game: laps are totalled as time, with no score, and the placements name the winner', async () => {
    const recorded = await record({
      title: 'Ligretto',
      sides: [
        { name: 'Sam', placement: 1, players: ['Sam'] },
        { name: 'Alex', placement: 2, players: ['Alex'] },
      ],
      rounds: [0, 0, 0],
    });
    const laps = (side: string, ...seconds: number[]): PartGiven[] =>
      seconds.map((value, index) => ({ measure: PlayScoreMeasure.Time, round: index + 1, side, value }));
    await score(recorded, [...laps('Sam', 61.5, 58.5, 60), ...laps('Alex', 62, 63, 64.25)]);

    const { outcomes, totals } = await readBack(recorded.playId);

    expect(totals).toEqual({
      Sam: { agrees: null, score: null, time: 180 },
      Alex: { agrees: null, score: null, time: 189.25 },
    });
    expect(outcomes).toEqual({
      Sam: { outcome: Won, stated: false },
      Alex: { outcome: Lost, stated: false },
    });
  });

  it('a game won by rounds: each round has a result the scores could not give, and none decides the play', async () => {
    const recorded = await record({
      title: 'Hearts',
      sides: [
        { name: 'Sam', players: ['Sam'], score: 9 },
        { name: 'Alex', players: ['Alex'], score: 17 },
      ],
      rounds: [0, 0],
    });
    // The lowest score wins a round, so the results are stated against the
    // higher score.
    await score(recorded, [
      { side: 'Sam', round: 1, value: 4 },
      { side: 'Alex', round: 1, value: 9 },
      { side: 'Sam', round: 2, value: 5 },
      { side: 'Alex', round: 2, value: 8 },
    ]);
    const stated: [string, Outcome][] = [
      ['Sam', Won],
      ['Alex', Lost],
    ];
    await db.client.playRoundResult.createMany({
      data: [1, 2].flatMap((round) =>
        stated.map(([side, outcome]) => ({
          playId: recorded.playId,
          roundId: idOf(recorded.rounds, round),
          sideId: idOf(recorded.sides, side),
          outcome,
        })),
      ),
    });

    const { outcomes, play, totals } = await readBack(recorded.playId);

    expect(
      play.rounds.map(({ number, results }) => [
        number,
        Object.fromEntries(results.map(({ outcome, side }) => [side.name, outcome])),
      ]),
    ).toEqual([
      [1, { Sam: Won, Alex: Lost }],
      [2, { Sam: Won, Alex: Lost }],
    ]);
    expect(totals).toEqual({
      Sam: { agrees: true, score: 9, time: null },
      Alex: { agrees: true, score: 17, time: null },
    });
    expect(outcomes).toEqual({
      Sam: { outcome: OUTCOME_NOT_RECORDED, stated: false },
      Alex: { outcome: OUTCOME_NOT_RECORDED, stated: false },
    });
  });

  it('a cooperative play corrected from a side each to one side: the parts move first, and each player keeps their share', async () => {
    const names = ['Sam', 'Alex', 'Kim', 'Jo'];
    const recorded = await record({
      title: 'Hanabi',
      categories: ['Fireworks'],
      sides: names.map((name) => ({ name, players: [name] })),
    });
    await score(
      recorded,
      names.map((name, index) => ({ category: 'Fireworks', player: name, side: name, value: index + 4 })),
    );
    const { playId } = recorded;
    const together = idOf(recorded.sides, 'Sam');
    const emptied = names.slice(1).map((name) => idOf(recorded.sides, name));

    await db.client.$transaction([
      db.client.playPlayer.updateMany({ where: { playId }, data: { sideId: together } }),
      db.client.playScorePart.updateMany({ where: { playId }, data: { sideId: together } }),
      db.client.playSide.deleteMany({ where: { id: { in: emptied } } }),
      db.client.playSide.update({ where: { id: together }, data: { name: 'Everyone', outcome: Won, score: 22 } }),
    ]);

    const { outcomes, play, totals } = await readBack(playId);

    expect(play.scoreParts.map(({ value }) => value).sort((a, b) => a - b)).toEqual([4, 5, 6, 7]);
    expect(totals).toEqual({ Everyone: { agrees: true, score: 22, time: null } });
    expect(outcomes).toEqual({ Everyone: { outcome: Won, stated: true } });
  });
});
