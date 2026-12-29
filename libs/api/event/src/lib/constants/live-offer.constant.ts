import type { Prisma } from '@bge/database';

/**
 * An offered game that is live: not taken back, and its collection entry not
 * removed. An offer whose collection entry was removed stays in place,
 * untouched, and shows again in every read if the game is added back (#1221).
 * Every offered-games read and its total filters on this, and so does the
 * vote eligibility of only those offering games
 * (`VoteEligibility.PoolParticipants`).
 *
 * It is an offer of a game: a product can't be offered until #1578, so an
 * offer whose collection entry names one is no offered game (#1573).
 */
export const LIVE_OFFER = {
  removedAt: null,
  collection: { is: { deletedAt: null, productId: null } },
} as const satisfies Prisma.EventAttendeeGameListWhereInput;
