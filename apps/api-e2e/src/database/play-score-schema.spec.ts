import type { Prisma } from '@bge/database';
import { PlayOutcome, PlayScoreMeasure } from '@bge/database';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlatformGame, day, refusalOf } from './play-fixtures';

/**
 * What the tables for a play's rounds, score categories and score parts
 * guarantee on their own, in Postgres (#2009).
 *
 * Every key from one of them to a side, a player, a round, a category or a
 * sitting carries the play, so none can reach into another play. Three of those
 * keys refuse a delete, and deleting the play still takes everything on it. The
 * rest is hand-written in the migration: the CHECKs, and the one value a cell
 * holds, which counts a missing round, category or player as a value.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */

interface ArrangedPlay {
  categoryId: string;
  playerId: string;
  playId: string;
  roundId: string;
  sideId: string;
  sittingId: string;
}

type PartGiven = Omit<Prisma.PlayScorePartUncheckedCreateInput, 'playId' | 'sideId' | 'value'> & {
  sideId?: string;
  value?: number;
};

describe('the score tables of a play (#2009)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A play with one side and a player on it, its current sitting, round 1 begun in that sitting, and one category. */
  const arrangePlay = async (): Promise<ArrangedPlay> => {
    const { id: playId } = await db.client.play.create({
      data: { platformGameId: await arrangePlatformGame(db.client) },
    });
    const { id: sideId } = await db.client.playSide.create({ data: { playId } });
    const { id: playerId } = await db.client.playPlayer.create({ data: { playId, sideId } });
    const { id: sittingId } = await db.client.playSitting.create({ data: { playId, date: day('2026-12-19') } });
    await db.client.play.update({ where: { id: playId }, data: { currentSittingId: sittingId } });
    const { id: roundId } = await db.client.playRound.create({ data: { playId, number: 1, sittingId } });
    const { id: categoryId } = await db.client.playScoreCategory.create({
      data: { playId, name: 'Birds', position: 0 },
    });

    return { categoryId, playerId, playId, roundId, sideId, sittingId };
  };

  /** One part on `on`'s play, for its side unless given another, worth 1 unless given a value. */
  const part = (on: ArrangedPlay, given: PartGiven = {}) =>
    db.client.playScorePart.create({ data: { playId: on.playId, sideId: on.sideId, value: 1, ...given } });

  /** The ids of the parts left on a play. */
  const partsLeft = async (playId: string): Promise<string[]> =>
    (await db.client.playScorePart.findMany({ where: { playId }, select: { id: true } })).map(({ id }) => id);

  describe('one play', () => {
    it('refuses a part whose side, player, round or category is on another play', async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];

      await expect(refusalOf(part(mine, { sideId: other.sideId }))).resolves.toContain(
        'play_score_parts_play_id_side_id_fkey',
      );
      await expect(refusalOf(part(mine, { playerId: other.playerId }))).resolves.toContain(
        'play_score_parts_play_id_player_id_fkey',
      );
      await expect(refusalOf(part(mine, { roundId: other.roundId }))).resolves.toContain(
        'play_score_parts_play_id_round_id_fkey',
      );
      await expect(refusalOf(part(mine, { categoryId: other.categoryId }))).resolves.toContain(
        'play_score_parts_play_id_category_id_fkey',
      );
    });

    it("refuses a round that began in another play's sitting, and a round result for another play's side or round", async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];
      const { playId } = mine;
      const result = (data: { roundId: string; sideId: string }) =>
        refusalOf(db.client.playRoundResult.create({ data: { playId, outcome: PlayOutcome.Won, ...data } }));

      await expect(
        refusalOf(db.client.playRound.create({ data: { playId, number: 2, sittingId: other.sittingId } })),
      ).resolves.toContain('play_rounds_play_id_sitting_id_fkey');
      await expect(result({ roundId: mine.roundId, sideId: other.sideId })).resolves.toContain(
        'play_round_results_play_id_side_id_fkey',
      );
      await expect(result({ roundId: other.roundId, sideId: mine.sideId })).resolves.toContain(
        'play_round_results_play_id_round_id_fkey',
      );
    });

    it('takes a part naming a player who is on a different side of the same play', async () => {
      const mine = await arrangePlay();
      const { id: earlierSideId } = await db.client.playSide.create({ data: { playId: mine.playId } });

      // What a player who changed sides leaves behind: the part stays with the
      // side it was scored for.
      const { id } = await part(mine, { playerId: mine.playerId, sideId: earlierSideId });

      await expect(
        db.client.playScorePart.findUniqueOrThrow({ where: { id }, select: { playerId: true, sideId: true } }),
      ).resolves.toEqual({ playerId: mine.playerId, sideId: earlierSideId });
    });
  });

  describe('one value for each cell', () => {
    it('refuses a second part for a whole side, with no player, round or category', async () => {
      const mine = await arrangePlay();
      await part(mine);

      await expect(refusalOf(part(mine, { value: 2 }))).resolves.toContain('play_score_parts_cell_key');
    });

    it('refuses a second part with the same player, round and category', async () => {
      const mine = await arrangePlay();
      const cell = { categoryId: mine.categoryId, playerId: mine.playerId, roundId: mine.roundId };
      await part(mine, cell);

      await expect(refusalOf(part(mine, { ...cell, value: 2 }))).resolves.toContain('play_score_parts_cell_key');
    });

    it('takes a time beside a score in one cell', async () => {
      const mine = await arrangePlay();
      await part(mine, { roundId: mine.roundId });
      await part(mine, { measure: PlayScoreMeasure.Time, roundId: mine.roundId, value: 61.5 });

      await expect(partsLeft(mine.playId)).resolves.toHaveLength(2);
    });

    it("refuses a second result for one side in one round, and takes the other side's", async () => {
      const mine = await arrangePlay();
      const { playId, roundId } = mine;
      const { id: otherSideId } = await db.client.playSide.create({ data: { playId } });
      const result = (sideId: string, outcome: PlayOutcome) =>
        db.client.playRoundResult.create({ data: { playId, roundId, sideId, outcome } });
      await result(mine.sideId, PlayOutcome.Won);
      await result(otherSideId, PlayOutcome.Lost);

      await expect(refusalOf(result(mine.sideId, PlayOutcome.Drew))).resolves.toContain(
        'play_round_results_round_id_side_id_key',
      );
    });
  });

  describe('what a row can say', () => {
    it('refuses round 0 and a repeated round number', async () => {
      const { playId } = await arrangePlay();
      const round = (number: number) => refusalOf(db.client.playRound.create({ data: { playId, number } }));

      await expect(round(0)).resolves.toContain('play_rounds_number_positive');
      await expect(round(1)).resolves.toContain('play_rounds_play_id_number_key');
    });

    it('refuses a repeated category name and a negative category position', async () => {
      const { playId } = await arrangePlay();
      const category = (name: string, position: number) =>
        refusalOf(db.client.playScoreCategory.create({ data: { playId, name, position } }));

      await expect(category('Birds', 1)).resolves.toContain('play_score_categories_play_id_name_key');
      await expect(category('Eggs', -1)).resolves.toContain('play_score_categories_position_not_negative');
    });

    it('refuses a negative time, and takes a negative score', async () => {
      const mine = await arrangePlay();

      await expect(refusalOf(part(mine, { measure: PlayScoreMeasure.Time, value: -1 }))).resolves.toContain(
        'play_score_parts_time_not_negative',
      );
      await expect(part(mine, { value: -5 })).resolves.toMatchObject({ measure: PlayScoreMeasure.Score, value: -5 });
    });

    // Written in SQL, so it is the database refusing the value and not the
    // client on its way there.
    it.each(['NaN', 'Infinity', '-Infinity'])('refuses a value of %s', async (value) => {
      const { playId, sideId } = await arrangePlay();

      await expect(
        refusalOf(
          db.client.$executeRaw`
            INSERT INTO play_score_parts (id, play_id, side_id, value, updated_at)
            VALUES (${randomUUID()}, ${playId}, ${sideId}, ${value}::float8, now())`,
        ),
      ).resolves.toContain('play_score_parts_value_finite');
    });
  });

  describe('what a delete leaves', () => {
    it('refuses to delete a side with a part, and a side with a round result', async () => {
      const mine = await arrangePlay();
      const { playId, roundId } = mine;
      // Sides with nobody on them, so nothing but the part or the result holds
      // each one.
      const [scored, placed] = [
        await db.client.playSide.create({ data: { playId } }),
        await db.client.playSide.create({ data: { playId } }),
      ];
      await part(mine, { sideId: scored.id });
      await db.client.playRoundResult.create({
        data: { playId, roundId, sideId: placed.id, outcome: PlayOutcome.Won },
      });

      await expect(refusalOf(db.client.playSide.delete({ where: { id: scored.id } }))).resolves.toContain(
        'play_score_parts_play_id_side_id_fkey',
      );
      await expect(refusalOf(db.client.playSide.delete({ where: { id: placed.id } }))).resolves.toContain(
        'play_round_results_play_id_side_id_fkey',
      );
      await expect(db.client.playSide.count({ where: { playId } })).resolves.toBe(3);
    });

    it('deletes a side once its parts have moved to another', async () => {
      const mine = await arrangePlay();
      const { playId } = mine;
      const { id: emptied } = await db.client.playSide.create({ data: { playId } });
      const { id: partId } = await part(mine, { sideId: emptied });

      await db.client.$transaction([
        db.client.playScorePart.update({ where: { id: partId }, data: { sideId: mine.sideId } }),
        db.client.playSide.delete({ where: { id: emptied } }),
      ]);

      await expect(
        db.client.playScorePart.findMany({ where: { playId }, select: { id: true, sideId: true } }),
      ).resolves.toEqual([{ id: partId, sideId: mine.sideId }]);
    });

    it('refuses to delete a sitting a round began in', async () => {
      const { playId } = await arrangePlay();
      // Not the current sitting, which the play's own key holds.
      const { id: sittingId } = await db.client.playSitting.create({ data: { playId, date: day('2026-12-12') } });
      await db.client.playRound.create({ data: { playId, number: 2, sittingId } });

      await expect(refusalOf(db.client.playSitting.delete({ where: { id: sittingId } }))).resolves.toContain(
        'play_rounds_play_id_sitting_id_fkey',
      );
    });

    it('deleting a round, a category and a player each deletes its parts and leaves the others', async () => {
      const mine = await arrangePlay();
      const { categoryId, playerId, playId, roundId } = mine;
      const [ofRound, ofCategory, ofPlayer, ofSide] = [
        await part(mine, { roundId }),
        await part(mine, { categoryId }),
        await part(mine, { playerId }),
        await part(mine),
      ];
      await db.client.playRoundResult.create({
        data: { playId, roundId, sideId: mine.sideId, outcome: PlayOutcome.Won },
      });
      const left = async () => (await partsLeft(playId)).sort();
      const ids = (...parts: { id: string }[]) => parts.map(({ id }) => id).sort();

      await expect(left()).resolves.toEqual(ids(ofRound, ofCategory, ofPlayer, ofSide));

      await db.client.playRound.delete({ where: { id: roundId } });
      await expect(left()).resolves.toEqual(ids(ofCategory, ofPlayer, ofSide));
      await expect(db.client.playRoundResult.count({ where: { playId } })).resolves.toBe(0);

      await db.client.playScoreCategory.delete({ where: { id: categoryId } });
      await expect(left()).resolves.toEqual(ids(ofPlayer, ofSide));

      await db.client.playPlayer.delete({ where: { id: playerId } });
      await expect(left()).resolves.toEqual(ids(ofSide));
    });

    it('deletes rounds, round results, categories and parts with the play', async () => {
      const mine = await arrangePlay();
      const { categoryId, playerId, playId, roundId, sideId } = mine;
      await part(mine, { categoryId, playerId, roundId });
      await part(mine, { measure: PlayScoreMeasure.Time, value: 90 });
      await db.client.playRoundResult.create({ data: { playId, roundId, sideId, outcome: PlayOutcome.Won } });

      await db.client.play.delete({ where: { id: playId } });

      await expect(
        Promise.all([
          db.client.playRound.count({ where: { playId } }),
          db.client.playRoundResult.count({ where: { playId } }),
          db.client.playScoreCategory.count({ where: { playId } }),
          db.client.playScorePart.count({ where: { playId } }),
          db.client.playSide.count({ where: { playId } }),
        ]),
      ).resolves.toEqual([0, 0, 0, 0, 0]);
    });
  });
});
