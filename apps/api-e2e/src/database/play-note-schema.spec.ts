import { PlayNoteSharing } from '@bge/database';
import { makeNotesPrivate, sharingChangeWhere } from '@bge/play';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { NoteArranged } from './play-fixtures';
import { arrangeNote, arrangePlatformGame, arrangePlay, arrangeUser, refusalOf } from './play-fixtures';

/**
 * What the play notes' table guarantees on its own, in Postgres (#2011).
 *
 * A note is its author's, and private until they share it. Its key to the play
 * carries the play's game, so a note is always found under the game that was
 * played, and its key to a side carries the play. Deleting the play or the side
 * keeps the note: each key clears only its own column, which the migration
 * writes by hand because Prisma's models can't say it.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */

interface ArrangedPlay {
  platformGameId: string;
  playId: string;
  sideId: string;
}

describe("the play notes' table (#2011)", () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A play with one side and nobody on it, so nothing but a note holds the side. */
  const arrangeEmptyPlay = async (): Promise<ArrangedPlay> => {
    const platformGameId = await arrangePlatformGame(db.client);
    const { id: playId } = await db.client.play.create({ data: { platformGameId } });
    const { id: sideId } = await db.client.playSide.create({ data: { playId } });

    return { platformGameId, playId, sideId };
  };

  const noteOf = (id: string) => db.client.playNote.findUniqueOrThrow({ where: { id } });

  it('is private until its author shares it', async () => {
    const { playId } = await arrangeEmptyPlay();
    const id = await arrangeNote(db.client, { authorId: await arrangeUser(db.client), playId });

    await expect(noteOf(id)).resolves.toMatchObject({ playId, sharing: PlayNoteSharing.Private, sideId: null });
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['a tab and a line break', '\t\n'],
  ])('refuses a note whose text is %s', async (_name, text) => {
    const { playId } = await arrangeEmptyPlay();
    const authorId = await arrangeUser(db.client);

    await expect(refusalOf(arrangeNote(db.client, { authorId, playId, text }))).resolves.toContain(
      'play_notes_says_something',
    );
  });

  describe('the side it is shared with', () => {
    it("takes one of the play's own sides, and refuses another play's", async () => {
      const [mine, other] = [await arrangeEmptyPlay(), await arrangeEmptyPlay()];
      const note = { authorId: await arrangeUser(db.client), playId: mine.playId, sharing: PlayNoteSharing.Side };

      await expect(refusalOf(arrangeNote(db.client, { ...note, sideId: other.sideId }))).resolves.toContain(
        'play_notes_play_id_side_id_fkey',
      );
      await expect(noteOf(await arrangeNote(db.client, { ...note, sideId: mine.sideId }))).resolves.toMatchObject({
        sideId: mine.sideId,
      });
    });

    it.each([PlayNoteSharing.Private, PlayNoteSharing.People, PlayNoteSharing.Audience])(
      'refuses a side on a note whose sharing is %s',
      async (sharing) => {
        const { playId, sideId } = await arrangeEmptyPlay();
        const authorId = await arrangeUser(db.client);

        await expect(refusalOf(arrangeNote(db.client, { authorId, playId, sharing, sideId }))).resolves.toContain(
          'play_notes_side_only_when_shared_with_it',
        );
      },
    );
  });

  describe('the game it is found under', () => {
    it("refuses a note whose game isn't its play's", async () => {
      const { playId } = await arrangeEmptyPlay();
      const [authorId, platformGameId] = [await arrangeUser(db.client), await arrangePlatformGame(db.client)];

      await expect(refusalOf(arrangeNote(db.client, { authorId, platformGameId, playId }))).resolves.toContain(
        'play_notes_play_id_platform_game_id_fkey',
      );
    });

    it("follows the play's game when that is corrected", async () => {
      const { playId } = await arrangeEmptyPlay();
      const id = await arrangeNote(db.client, { authorId: await arrangeUser(db.client), playId });
      const platformGameId = await arrangePlatformGame(db.client);

      await db.client.play.update({ where: { id: playId }, data: { platformGameId } });

      await expect(noteOf(id)).resolves.toMatchObject({ platformGameId, playId });
    });
  });

  describe('what a delete leaves', () => {
    // Deleting the play can leave the key of a side it took with it, so this
    // doesn't say what becomes of `sideId`. A note is private once its play is
    // gone, whatever its `sharing` and its side still say.
    it.each([PlayNoteSharing.Private, PlayNoteSharing.Side, PlayNoteSharing.People, PlayNoteSharing.Audience])(
      'keeps a note whose sharing is %s when its play is deleted, with its text and its game',
      async (sharing) => {
        const { platformGameId, playId, sideId } = await arrangeEmptyPlay();
        const authorId = await arrangeUser(db.client);
        const id = await arrangeNote(db.client, {
          authorId,
          playId,
          sharing,
          sideId: sharing === PlayNoteSharing.Side ? sideId : undefined,
          text: 'Section 5 was tricky.',
        });

        await db.client.play.delete({ where: { id: playId } });

        await expect(noteOf(id)).resolves.toMatchObject({
          authorId,
          platformGameId,
          playId: null,
          text: 'Section 5 was tricky.',
        });
        await expect(db.client.playSide.count({ where: { playId } })).resolves.toBe(0);
      },
    );

    it('keeps a note when the side it was shared with is deleted, still on its play', async () => {
      const { playId, sideId } = await arrangeEmptyPlay();
      const id = await arrangeNote(db.client, {
        authorId: await arrangeUser(db.client),
        playId,
        sharing: PlayNoteSharing.Side,
        sideId,
      });

      await db.client.playSide.delete({ where: { id: sideId } });

      await expect(noteOf(id)).resolves.toMatchObject({ playId, sharing: PlayNoteSharing.Side, sideId: null });
    });

    it("deletes an author's notes with their account, and leaves the play", async () => {
      const { playId } = await arrangeEmptyPlay();
      const [authorId, otherId] = [await arrangeUser(db.client), await arrangeUser(db.client)];
      await arrangeNote(db.client, { authorId, playId });
      const kept = await arrangeNote(db.client, { authorId: otherId, playId });

      await db.client.user.delete({ where: { id: authorId } });

      await expect(db.client.playNote.findMany({ where: { playId }, select: { id: true } })).resolves.toEqual([
        { id: kept },
      ]);
      await expect(db.client.play.count({ where: { id: playId } })).resolves.toBe(1);
    });
  });

  describe("making a person's notes on a play private", () => {
    it('takes back every note of theirs on it, and no other', async () => {
      const [authorId, otherId] = [await arrangeUser(db.client), await arrangeUser(db.client)];
      const { playId, sideId } = await arrangeEmptyPlay();
      const elsewhere = await arrangeEmptyPlay();
      const note = (given: Omit<NoteArranged, 'authorId' | 'playId'> & { authorId?: string; playId?: string }) =>
        arrangeNote(db.client, { authorId, playId, ...given });
      const taken = [
        await note({ sharing: PlayNoteSharing.Side, sideId }),
        await note({ sharing: PlayNoteSharing.People }),
        await note({ sharing: PlayNoteSharing.Audience }),
        await note({ sharing: PlayNoteSharing.Private }),
      ];
      const onAnotherPlay = await note({ playId: elsewhere.playId, sharing: PlayNoteSharing.People });
      const someoneElses = await note({ authorId: otherId, sharing: PlayNoteSharing.Side, sideId });

      await expect(db.client.$transaction((tx) => makeNotesPrivate(tx, { playId, userId: authorId }))).resolves.toBe(3);

      for (const id of taken) {
        await expect(noteOf(id)).resolves.toMatchObject({ playId, sharing: PlayNoteSharing.Private, sideId: null });
      }

      await expect(noteOf(onAnotherPlay)).resolves.toMatchObject({ sharing: PlayNoteSharing.People });
      await expect(noteOf(someoneElses)).resolves.toMatchObject({ sharing: PlayNoteSharing.Side, sideId });
    });
  });

  describe('whose sharing a write may change', () => {
    /** A play with its author on one side and someone else on another, and the author's note shared with the first. */
    const arrangeSideNote = async () => {
      const [authorId, otherId] = [await arrangeUser(db.client), await arrangeUser(db.client)];
      const playId = await arrangePlay(db.client, { people: [{ userId: authorId }, { userId: otherId }] });
      const sideOf = async (userId: string) => {
        const { sideId } = await db.client.playPlayer.findUniqueOrThrow({
          where: { playId_userId: { playId, userId } },
          select: { sideId: true },
        });
        if (!sideId) {
          throw new Error(`User ${userId} is on no side of play ${playId}`);
        }

        return sideId;
      };

      const [firstSide, otherSide] = [await sideOf(authorId), await sideOf(otherId)];
      const id = await arrangeNote(db.client, {
        authorId,
        playId,
        sharing: PlayNoteSharing.Side,
        sideId: firstSide,
      });

      return { authorId, firstSide, id, otherId, otherSide, playId };
    };

    /** The levels `userId` may move the note to, as a write's `where` finds it. */
    const levelsOpenTo = async (userId: string, id: string): Promise<PlayNoteSharing[]> => {
      const open: PlayNoteSharing[] = [];

      for (const next of Object.values(PlayNoteSharing)) {
        if (await db.client.playNote.findFirst({ where: { id, AND: sharingChangeWhere(userId, next) } })) {
          open.push(next);
        }
      }

      return open;
    };

    it('leaves a note shared with a side to its author after they change sides, and after that side is deleted', async () => {
      const { authorId, firstSide, id, otherId, otherSide, playId } = await arrangeSideNote();
      const everyLevel = Object.values(PlayNoteSharing);
      expect(await levelsOpenTo(authorId, id)).toEqual(everyLevel);

      await db.client.playPlayer.update({
        where: { playId_userId: { playId, userId: authorId } },
        data: { sideId: otherSide },
      });
      expect(await levelsOpenTo(authorId, id)).toEqual(everyLevel);

      await db.client.playSide.delete({ where: { id: firstSide } });
      expect(await levelsOpenTo(authorId, id)).toEqual(everyLevel);
      expect(await levelsOpenTo(otherId, id)).toEqual([]);
    });

    it('lets an author who is off the play only take their note back', async () => {
      const { authorId, id, playId } = await arrangeSideNote();

      await db.client.playPlayer.delete({ where: { playId_userId: { playId, userId: authorId } } });

      expect(await levelsOpenTo(authorId, id)).toEqual([PlayNoteSharing.Private]);
    });

    it('lets an author whose play was deleted only take their note back', async () => {
      const { authorId, id, playId } = await arrangeSideNote();

      await db.client.play.delete({ where: { id: playId } });

      expect(await levelsOpenTo(authorId, id)).toEqual([PlayNoteSharing.Private]);
    });
  });
});
