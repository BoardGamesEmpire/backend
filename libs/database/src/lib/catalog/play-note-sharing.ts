import { PlayNoteSharing } from '../client';

/**
 * The sharing levels that show a play note to someone besides its author
 * (#2011). A level missing here is private: `AbilityFactory` denies everyone but
 * the author every note whose level isn't one of these, so a level added to the
 * enum stays closed until it is listed.
 *
 * A level alone doesn't say that a note is shared now. One whose play is gone is
 * private, and so is one shared with a side that is gone. `sharingOf` in
 * `@bge/play` answers that for a loaded note.
 */
export const SHARED_PLAY_NOTE_LEVELS: readonly PlayNoteSharing[] = [
  PlayNoteSharing.Side,
  PlayNoteSharing.People,
  PlayNoteSharing.Audience,
];
