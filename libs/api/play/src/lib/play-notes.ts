import type { PlayNote, Prisma } from '@bge/database';
import { PlayNoteSharing, SHARED_PLAY_NOTE_LEVELS } from '@bge/database';

/**
 * Who a note is shared with now: Private once its play is gone, or the side it
 * was shared with is (#2011). Deleting either keeps the note and leaves its
 * `sharing` as it was, so read this and never `sharing` alone.
 */
export function sharingOf({
  playId,
  sharing,
  sideId,
}: Pick<PlayNote, 'playId' | 'sharing' | 'sideId'>): PlayNoteSharing {
  if (!playId || !SHARED_PLAY_NOTE_LEVELS.includes(sharing)) {
    return PlayNoteSharing.Private;
  }

  return sharing === PlayNoteSharing.Side && !sideId ? PlayNoteSharing.Private : sharing;
}

/**
 * Makes a person's shared notes on a play private, and answers how many there
 * were (#2011). Call it in the transaction that takes them off the play: their
 * notes stay theirs, and nobody else reads them from then on.
 */
export async function makeNotesPrivate(
  tx: Prisma.TransactionClient,
  on: { playId: string; userId: string },
): Promise<number> {
  const { count } = await tx.playNote.updateMany({
    where: { authorId: on.userId, playId: on.playId, sharing: { not: PlayNoteSharing.Private } },
    // Together, because the database refuses a side on a private note.
    data: { sharing: PlayNoteSharing.Private, sideId: null },
  });

  return count;
}

/**
 * The stored notes whose sharing `userId` may change to `next`, for a write's
 * `where`: their own, and for any level but Private only while they are on the
 * note's play (#2011).
 *
 * It doesn't test the level the note has now. The conditions of
 * `update:play_note:sharing` do, and as a write's `where` they would lock an
 * author out of a note shared with a side they have left, or with one that was
 * deleted. Ask that permission of the note as it will be instead.
 */
export function sharingChangeWhere(userId: string, next: PlayNoteSharing): Prisma.PlayNoteWhereInput {
  if (next === PlayNoteSharing.Private) {
    return { authorId: userId };
  }

  return { authorId: userId, play: { is: { players: { some: { userId } } } } };
}
