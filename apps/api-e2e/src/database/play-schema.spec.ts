import type { Play, PlayPlayer, PlayPresence, PlaySide, PlaySitting } from '@bge/database';
import { PlayOutcome, PlayRole } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeOccurrence, arrangePlatformGame, arrangeUser, day } from './play-fixtures';

/**
 * What the play tables guarantee on their own, in Postgres (#2007).
 *
 * A player's side, a play's current sitting and a presence row all carry the
 * play in their key, so none of them can reach into another play. The rest are
 * hand-written: the CHECKs, and the trigger that keeps a play's release to its
 * own platform game, which was lost with the old table and put back.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */

/** What refused `write`, in full, for its constraint's name. Fails when nothing did. */
async function refusalOf(write: Promise<unknown>): Promise<string> {
  try {
    await write;
  } catch (error) {
    return inspect(error, { depth: null, showHidden: true });
  }

  throw new Error('Expected the database to refuse this write, and it took it.');
}

interface ArrangedPlay {
  play: Play;
  player: PlayPlayer;
  presence: PlayPresence;
  side: PlaySide;
  sitting: PlaySitting;
}

describe('the play tables (#2007)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A play with one side, one player on it, and one sitting they were at, which is the current one. */
  const arrangePlay = async (
    on: { occurrenceId?: string; recordedById?: string; userId?: string } = {},
  ): Promise<ArrangedPlay> => {
    const { id: playId } = await db.client.play.create({
      data: { platformGameId: await arrangePlatformGame(db.client), recordedById: on.recordedById },
    });
    const side = await db.client.playSide.create({ data: { playId } });
    const player = await db.client.playPlayer.create({ data: { playId, sideId: side.id, userId: on.userId } });
    const sitting = await db.client.playSitting.create({
      data: { playId, date: day('2026-12-19'), occurrenceId: on.occurrenceId },
    });
    const presence = await db.client.playPresence.create({
      data: { playId, sittingId: sitting.id, playerId: player.id },
    });
    const play = await db.client.play.update({ where: { id: playId }, data: { currentSittingId: sitting.id } });

    return { play, player, presence, side, sitting };
  };

  describe('one play', () => {
    it('refuses a current sitting from another play', async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];

      await expect(
        refusalOf(db.client.play.update({ where: { id: mine.play.id }, data: { currentSittingId: other.sitting.id } })),
      ).resolves.toContain('plays_id_current_sitting_id_fkey');
    });

    it("refuses a player on another play's side", async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];

      await expect(
        refusalOf(db.client.playPlayer.create({ data: { playId: mine.play.id, sideId: other.side.id } })),
      ).resolves.toContain('play_players_play_id_side_id_fkey');
    });

    it("refuses presence for another play's player, and at another play's sitting", async () => {
      const [mine, other] = [await arrangePlay(), await arrangePlay()];
      const playId = mine.play.id;

      await expect(
        refusalOf(
          db.client.playPresence.create({ data: { playId, sittingId: mine.sitting.id, playerId: other.player.id } }),
        ),
      ).resolves.toContain('play_presence_play_id_player_id_fkey');
      await expect(
        refusalOf(
          db.client.playPresence.create({ data: { playId, sittingId: other.sitting.id, playerId: mine.player.id } }),
        ),
      ).resolves.toContain('play_presence_play_id_sitting_id_fkey');
    });

    it('refuses a release of another platform game', async () => {
      const { play } = await arrangePlay();
      const release = await db.client.gameRelease.create({
        data: { platformGameId: await arrangePlatformGame(db.client), editionKey: randomUUID() },
      });

      await expect(
        refusalOf(db.client.play.update({ where: { id: play.id }, data: { releaseId: release.id } })),
      ).resolves.toContain('Integrity violation in plays');
    });
  });

  describe('who has a result', () => {
    it('refuses someone who played with no side, and a game master or a spectator with one', async () => {
      const { play, side } = await arrangePlay();
      const place = (data: { role: PlayRole; sideId?: string }) =>
        refusalOf(db.client.playPlayer.create({ data: { playId: play.id, ...data } }));

      await expect(place({ role: PlayRole.Player })).resolves.toContain('play_players_side_when_playing');
      await expect(place({ role: PlayRole.GameMaster, sideId: side.id })).resolves.toContain(
        'play_players_side_when_playing',
      );
      await expect(place({ role: PlayRole.Spectator, sideId: side.id })).resolves.toContain(
        'play_players_side_when_playing',
      );
    });

    it.each([PlayRole.GameMaster, PlayRole.Spectator])(
      'refuses an outcome or an elimination for a %s, who did not play',
      async (role) => {
        const { play } = await arrangePlay();
        const place = (data: { eliminated?: boolean; outcome?: PlayOutcome }) =>
          refusalOf(db.client.playPlayer.create({ data: { playId: play.id, role, ...data } }));

        await expect(place({ outcome: PlayOutcome.Won })).resolves.toContain('play_players_result_when_playing');
        await expect(place({ eliminated: true })).resolves.toContain('play_players_result_when_playing');
      },
    );

    it('refuses placement 0, a negative length, and leaving before arriving', async () => {
      const { presence, side, sitting } = await arrangePlay();

      await expect(
        refusalOf(db.client.playSide.update({ where: { id: side.id }, data: { placement: 0 } })),
      ).resolves.toContain('play_sides_placement_positive');
      await expect(
        refusalOf(db.client.playSitting.update({ where: { id: sitting.id }, data: { durationMinutes: -1 } })),
      ).resolves.toContain('play_sittings_duration_not_negative');
      await expect(
        refusalOf(
          db.client.playPresence.update({
            where: { id: presence.id },
            data: { joinedAt: new Date('2026-12-19T20:00:00Z'), leftAt: new Date('2026-12-19T19:00:00Z') },
          }),
        ),
      ).resolves.toContain('play_presence_left_after_joined');
    });
  });

  describe('what a delete leaves', () => {
    it('refuses to delete a side with players on it, and the current sitting', async () => {
      const { side, sitting } = await arrangePlay();

      await expect(refusalOf(db.client.playSide.delete({ where: { id: side.id } }))).resolves.toContain(
        'play_players_play_id_side_id_fkey',
      );
      await expect(refusalOf(db.client.playSitting.delete({ where: { id: sitting.id } }))).resolves.toContain(
        'plays_id_current_sitting_id_fkey',
      );
    });

    it('deletes sides, players, sittings and presence with the play', async () => {
      const { play } = await arrangePlay();
      const playId = play.id;

      await db.client.play.delete({ where: { id: playId } });

      await expect(
        Promise.all([
          db.client.playSide.count({ where: { playId } }),
          db.client.playPlayer.count({ where: { playId } }),
          db.client.playSitting.count({ where: { playId } }),
          db.client.playPresence.count({ where: { playId } }),
        ]),
      ).resolves.toEqual([0, 0, 0, 0]);
    });

    it('keeps the play when the date it was played at is deleted, at no event', async () => {
      const occurrenceId = await arrangeOccurrence(db.client);
      const { play, sitting } = await arrangePlay({ occurrenceId });

      await db.client.eventOccurrence.delete({ where: { id: occurrenceId } });

      await expect(
        db.client.play.findUniqueOrThrow({ where: { id: play.id }, select: { currentSitting: true } }),
      ).resolves.toEqual({ currentSitting: { ...sitting, occurrenceId: null } });
    });

    it('keeps the play when a player, or whoever recorded it, deletes their account', async () => {
      const [userId, recordedById] = [await arrangeUser(db.client), await arrangeUser(db.client)];
      const { play, player } = await arrangePlay({ recordedById, userId });

      await db.client.user.delete({ where: { id: userId } });
      await db.client.user.delete({ where: { id: recordedById } });

      await expect(
        db.client.play.findUniqueOrThrow({
          where: { id: play.id },
          select: { players: { select: { id: true, sideId: true, userId: true } }, recordedById: true },
        }),
      ).resolves.toEqual({
        players: [{ id: player.id, sideId: player.sideId, userId: null }],
        recordedById: null,
      });
    });
  });

  it("keeps a sitting's calendar day as it was given", async () => {
    const { sitting } = await arrangePlay();

    await expect(
      db.client.$queryRaw`SELECT "date"::text AS "date" FROM play_sittings WHERE id = ${sitting.id}`,
    ).resolves.toEqual([{ date: '2026-12-19' }]);
  });
});
