import type { Prisma } from '@bge/database';
import { PlayLogKind, PlayOutcome } from '@bge/database';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlatformGame, arrangeUser, refusalOf } from './play-fixtures';

/**
 * What the play log's table guarantees on its own, in Postgres (#2010).
 *
 * An entry says something: it has one of the two named kinds, text, or both.
 * The round, side and player it names are on its own play, because each key
 * carries the play, and none of them can be deleted while an entry names it.
 * Its place in the log is a stored position, so an entry that was forgotten can
 * go where it happened.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */

interface ArrangedPlay {
  playerId: string;
  playId: string;
  roundId: string;
  sideId: string;
}

type EntryGiven = Omit<Prisma.PlayLogEntryUncheckedCreateInput, 'playId' | 'position'> & { position?: number };

describe("the play log's table (#2010)", () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A play with one side, a player on it, and round 1. */
  const arrangePlay = async (): Promise<ArrangedPlay> => {
    const { id: playId } = await db.client.play.create({
      data: { platformGameId: await arrangePlatformGame(db.client) },
    });
    const { id: sideId } = await db.client.playSide.create({ data: { playId } });
    const { id: playerId } = await db.client.playPlayer.create({ data: { playId, sideId } });
    const { id: roundId } = await db.client.playRound.create({ data: { playId, number: 1 } });

    return { playerId, playId, roundId, sideId };
  };

  /** One entry in `on`'s log, first unless given a position. */
  const entry = (on: ArrangedPlay, given: EntryGiven) =>
    db.client.playLogEntry.create({ data: { playId: on.playId, position: 0, ...given } });

  /** The log in the order it is read: by position, then by id. */
  const logOf = async (playId: string): Promise<(string | null)[]> =>
    (
      await db.client.playLogEntry.findMany({
        where: { playId },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { text: true },
      })
    ).map(({ text }) => text);

  describe('what an entry says', () => {
    it('refuses an entry with neither a kind nor text', async () => {
      const mine = await arrangePlay();

      await expect(refusalOf(entry(mine, {}))).resolves.toContain('play_log_entries_says_something');
    });

    it.each([
      ['empty', ''],
      ['only spaces', '   '],
      ['a tab and a line break', '\t\n'],
    ])('refuses an entry with no kind whose text is %s', async (_name, text) => {
      const mine = await arrangePlay();

      await expect(refusalOf(entry(mine, { text }))).resolves.toContain('play_log_entries_says_something');
    });

    it('takes an elimination with no text, and text with no kind', async () => {
      const mine = await arrangePlay();

      await entry(mine, { kind: PlayLogKind.Elimination, playerId: mine.playerId });
      await entry(mine, { position: 1, text: 'A hard round.' });

      await expect(logOf(mine.playId)).resolves.toEqual([null, 'A hard round.']);
    });

    it('refuses an elimination or a side change that names no player', async () => {
      const mine = await arrangePlay();

      await expect(refusalOf(entry(mine, { kind: PlayLogKind.Elimination }))).resolves.toContain(
        'play_log_entries_kind_names_player',
      );
      await expect(refusalOf(entry(mine, { kind: PlayLogKind.SideChange, sideId: mine.sideId }))).resolves.toContain(
        'play_log_entries_kind_names_player',
      );
    });

    it('refuses a side change that names no side, and takes one that does', async () => {
      const mine = await arrangePlay();
      const { playerId, sideId } = mine;

      await expect(refusalOf(entry(mine, { kind: PlayLogKind.SideChange, playerId }))).resolves.toContain(
        'play_log_entries_side_change_names_side',
      );
      await expect(entry(mine, { kind: PlayLogKind.SideChange, playerId, sideId })).resolves.toMatchObject({
        kind: PlayLogKind.SideChange,
        playerId,
        sideId,
      });
    });

    it('refuses a negative position', async () => {
      const mine = await arrangePlay();

      await expect(refusalOf(entry(mine, { position: -1, text: 'Before the start.' }))).resolves.toContain(
        'play_log_entries_position_not_negative',
      );
    });

    it('leaves the player not eliminated when an elimination is logged', async () => {
      const mine = await arrangePlay();

      await entry(mine, { kind: PlayLogKind.Elimination, playerId: mine.playerId });

      await expect(
        db.client.playPlayer.findUniqueOrThrow({ where: { id: mine.playerId }, select: { eliminated: true } }),
      ).resolves.toEqual({ eliminated: false });
    });
  });

  describe('one play', () => {
    it('refuses a round, a side or a player from another play', async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];
      const naming = (named: EntryGiven) => refusalOf(entry(mine, { text: 'What happened.', ...named }));

      await expect(naming({ roundId: other.roundId })).resolves.toContain('play_log_entries_play_id_round_id_fkey');
      await expect(naming({ sideId: other.sideId })).resolves.toContain('play_log_entries_play_id_side_id_fkey');
      await expect(naming({ playerId: other.playerId })).resolves.toContain('play_log_entries_play_id_player_id_fkey');
    });
  });

  describe('its order', () => {
    it('reads back in position order after an entry is put in the middle', async () => {
      const mine = await arrangePlay();
      const { playId } = mine;
      await entry(mine, { position: 0, text: 'first' });
      await entry(mine, { position: 1, text: 'third' });
      await entry(mine, { position: 2, text: 'fourth' });

      // A position isn't unique, so the later entries move up in one update,
      // and no order of rows can refuse it.
      await db.client.$transaction([
        db.client.playLogEntry.updateMany({
          where: { playId, position: { gte: 1 } },
          data: { position: { increment: 1 } },
        }),
        db.client.playLogEntry.create({ data: { playId, position: 1, text: 'second' } }),
      ]);

      await expect(logOf(playId)).resolves.toEqual(['first', 'second', 'third', 'fourth']);
    });
  });

  describe('what a delete leaves', () => {
    it('refuses to delete a round, a side or a player an entry names, and takes each once an entry of text names it no longer', async () => {
      const mine = await arrangePlay();
      const { playerId, playId, roundId } = mine;
      // A side with nobody on it, so nothing but the entry holds it.
      const { id: sideId } = await db.client.playSide.create({ data: { playId } });
      const { id } = await entry(mine, { playerId, roundId, sideId, text: 'What happened.' });

      await expect(refusalOf(db.client.playRound.delete({ where: { id: roundId } }))).resolves.toContain(
        'play_log_entries_play_id_round_id_fkey',
      );
      await expect(refusalOf(db.client.playSide.delete({ where: { id: sideId } }))).resolves.toContain(
        'play_log_entries_play_id_side_id_fkey',
      );
      await expect(refusalOf(db.client.playPlayer.delete({ where: { id: playerId } }))).resolves.toContain(
        'play_log_entries_play_id_player_id_fkey',
      );

      await db.client.playLogEntry.update({ where: { id }, data: { playerId: null, roundId: null, sideId: null } });
      await db.client.playRound.delete({ where: { id: roundId } });
      await db.client.playSide.delete({ where: { id: sideId } });
      await db.client.playPlayer.delete({ where: { id: playerId } });

      await expect(logOf(playId)).resolves.toEqual(['What happened.']);
    });

    it('refuses to clear the player from an entry with a kind, or the side from a side change', async () => {
      const mine = await arrangePlay();
      const { playerId, sideId } = mine;
      const { id: elimination } = await entry(mine, { kind: PlayLogKind.Elimination, playerId });
      const { id: sideChange } = await entry(mine, { kind: PlayLogKind.SideChange, playerId, position: 1, sideId });
      const change = (id: string, data: Prisma.PlayLogEntryUncheckedUpdateInput) =>
        refusalOf(db.client.playLogEntry.update({ where: { id }, data }));

      await expect(change(elimination, { playerId: null })).resolves.toContain('play_log_entries_kind_names_player');
      await expect(change(sideChange, { sideId: null })).resolves.toContain('play_log_entries_side_change_names_side');
      // Clearing the kind too leaves an entry with no text saying nothing.
      await expect(change(elimination, { kind: null, playerId: null })).resolves.toContain(
        'play_log_entries_says_something',
      );
    });

    it.each<[string, (id: string, other: ArrangedPlay) => Promise<unknown>]>([
      [
        'is turned into text',
        (id) =>
          db.client.playLogEntry.update({
            where: { id },
            data: { kind: null, playerId: null, sideId: null, text: 'Sam changed sides.' },
          }),
      ],
      [
        'names another player and side',
        (id, { playerId, sideId }) => db.client.playLogEntry.update({ where: { id }, data: { playerId, sideId } }),
      ],
      ['is deleted', (id) => db.client.playLogEntry.delete({ where: { id } })],
    ])('takes the player and the side a side change named once it %s', async (_name, release) => {
      const mine = await arrangePlay();
      const { playId } = mine;
      // A side with nobody on it, and a player on the other one, so nothing but
      // the entry holds either.
      const { id: sideId } = await db.client.playSide.create({ data: { playId } });
      const { id: playerId } = await db.client.playPlayer.create({ data: { playId, sideId: mine.sideId } });
      const { id } = await entry(mine, { kind: PlayLogKind.SideChange, playerId, sideId });
      await expect(refusalOf(db.client.playPlayer.delete({ where: { id: playerId } }))).resolves.toContain(
        'play_log_entries_play_id_player_id_fkey',
      );

      await release(id, mine);
      await db.client.playPlayer.delete({ where: { id: playerId } });
      await db.client.playSide.delete({ where: { id: sideId } });

      await expect(
        Promise.all([
          db.client.playPlayer.count({ where: { playId } }),
          db.client.playSide.count({ where: { playId } }),
        ]),
      ).resolves.toEqual([1, 1]);
    });

    it("keeps an entry and its text when its author's account is deleted, with no author", async () => {
      const mine = await arrangePlay();
      const authorId = await arrangeUser(db.client);
      const { id } = await entry(mine, { authorId, text: 'Sam traded away the longest road.' });

      await db.client.user.delete({ where: { id: authorId } });

      await expect(
        db.client.playLogEntry.findUniqueOrThrow({ where: { id }, select: { authorId: true, text: true } }),
      ).resolves.toEqual({ authorId: null, text: 'Sam traded away the longest road.' });
    });

    it('deletes the entries with the play, one that names a round, a side and a player included', async () => {
      const mine = await arrangePlay();
      const { playerId, playId, roundId, sideId } = mine;
      await entry(mine, { kind: PlayLogKind.SideChange, playerId, roundId, sideId, text: 'Sam changed sides.' });
      await entry(mine, { position: 1, text: 'A hard round.' });
      // With a score part and a round result on the same round, side and
      // player, so every key that refuses a delete has a row to find (#2009).
      await db.client.playScorePart.create({ data: { playId, playerId, roundId, sideId, value: 1 } });
      await db.client.playRoundResult.create({ data: { playId, roundId, sideId, outcome: PlayOutcome.Won } });

      await db.client.play.delete({ where: { id: playId } });

      await expect(
        Promise.all([
          db.client.playLogEntry.count({ where: { playId } }),
          db.client.playScorePart.count({ where: { playId } }),
          db.client.playRoundResult.count({ where: { playId } }),
          db.client.playRound.count({ where: { playId } }),
          db.client.playSide.count({ where: { playId } }),
          db.client.playPlayer.count({ where: { playId } }),
        ]),
      ).resolves.toEqual([0, 0, 0, 0, 0, 0]);
    });
  });
});
