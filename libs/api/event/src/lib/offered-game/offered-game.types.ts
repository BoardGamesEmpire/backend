import type { ExpansionLink, Prisma } from '@bge/database';
import type { AttendeeSummary } from '../attendee/attendee-summary';
import type { OFFERED_GAME_SELECT } from './offered-game.select';

/**
 * An offered entry as {@link OFFERED_GAME_SELECT} reads it. Its collection
 * entry may name a product, which has no platform game (#1573).
 */
type OfferedEntryRow = Prisma.EventAttendeeGameListGetPayload<{ select: typeof OFFERED_GAME_SELECT }>;

/** An offered entry that offers a game. {@link isGameOffer} is the only way to one. */
export type OfferedGameEntry = Omit<OfferedEntryRow, 'collection'> & {
  collection: Omit<OfferedEntryRow['collection'], 'platformGame'> & {
    platformGame: NonNullable<OfferedEntryRow['collection']['platformGame']>;
  };
};

/**
 * Whether an offered entry offers a game. A product can't be offered until
 * #1578, so the reads leave one out and the writes refuse it (#1573).
 */
export function isGameOffer<T extends OfferedEntryRow>(row: T): row is OfferedGameEntry & T {
  return row.collection.platformGame !== null;
}

type EntryCollection = OfferedGameEntry['collection'];
type EntryPlatformGame = EntryCollection['platformGame'];

/**
 * What an offered entry supplies the event (#1187): the open nominations that
 * name it and its lineup games still ahead, the two facts the take-back's 409
 * checks. Each is `null` for a caller who can't read that kind of record, so
 * "none that you can see" never reads as "none".
 */
export interface OfferedGameSupplies {
  lineup: number | null;
  nominations: number | null;
}

/**
 * An offered game as the reads and the add serve it (#1185, #1187): the
 * entry, its game's base games, and what it supplies.
 */
export type OfferedGame = Omit<OfferedGameEntry, 'collection'> & {
  collection: Omit<EntryCollection, 'platformGame'> & {
    platformGame: Omit<EntryPlatformGame, 'game'> & {
      game: EntryPlatformGame['game'] & { baseGames: ExpansionLink[] };
    };
  };

  /**
   * Whether the game is on the acting user's wishlist (#1241); `null` for an
   * actor with no wishlist they can read, so "none that you can see" never
   * reads as "not wanted".
   */
  onWishlist: boolean | null;

  supplies: OfferedGameSupplies;
};

/** An offered game's attendee: the one summary every record that names an attendee serves. */
export type OfferedGameAttendee = AttendeeSummary;

/**
 * A row of the offered-games read (#1187): the offered game and its attendee,
 * or `null` for a caller who can't read that attendee. The row's
 * `attendeeId` is there either way.
 */
export type OfferedGameRow = OfferedGame & { attendee: OfferedGameAttendee | null };
