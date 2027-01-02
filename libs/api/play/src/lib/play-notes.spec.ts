import type { PlayNote } from '@bge/database';
import { PlayNoteSharing, SHARED_PLAY_NOTE_LEVELS } from '@bge/database';
import { sharingOf } from './play-notes';

const { Audience, People, Private, Side } = PlayNoteSharing;

type Shared = Pick<PlayNote, 'playId' | 'sharing' | 'sideId'>;

describe('sharingOf (#2011)', () => {
  it.each<Shared>([
    { playId: 'play-1', sharing: Private, sideId: null },
    { playId: 'play-1', sharing: Side, sideId: 'side-1' },
    { playId: 'play-1', sharing: People, sideId: null },
    { playId: 'play-1', sharing: Audience, sideId: null },
  ])('reads $sharing as it is stored while the note is on its play', (note) => {
    expect(sharingOf(note)).toBe(note.sharing);
  });

  it.each<[string, Shared]>([
    ['the people on a play that was deleted', { playId: null, sharing: People, sideId: null }],
    ['everyone who could see a play that was deleted', { playId: null, sharing: Audience, sideId: null }],
    // Deleting the play can leave the side's key behind.
    ['a side whose key outlived its play', { playId: null, sharing: Side, sideId: 'side-1' }],
    ['a side that was deleted', { playId: 'play-1', sharing: Side, sideId: null }],
  ])('reads a note shared with %s as private', (_name, note) => {
    expect(sharingOf(note)).toBe(Private);
  });
});

describe('SHARED_PLAY_NOTE_LEVELS (#2011)', () => {
  // A new level is private to everyone but its author until it is listed.
  it('names every level but Private', () => {
    expect([...SHARED_PLAY_NOTE_LEVELS].sort()).toEqual(
      Object.values(PlayNoteSharing)
        .filter((level) => level !== Private)
        .sort(),
    );
  });
});
