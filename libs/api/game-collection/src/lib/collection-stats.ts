import type { Prisma } from '@bge/database';
import { ContentType, effectiveContentType } from '@bge/database';

/** How many games, and how many expansions, a collection holds. */
export interface CollectionStats {
  expansions: number;
  games: number;
}

/** What counting reads of an entry of a game: its game, and the two content types that say what it is. */
export const COUNTED_ENTRY_SELECT = {
  platformGame: { select: { contentType: true, game: { select: { contentType: true } }, gameId: true } },
} as const satisfies Prisma.GameCollectionSelect;

export type CountedEntry = Prisma.GameCollectionGetPayload<{ select: typeof COUNTED_ENTRY_SELECT }>;

/**
 * The add-ons counted apart from games: the ones that need their base game to
 * be played. Not `ADD_ON_CONTENT_TYPES`, which also has standalone expansions,
 * mods and accessories. Those count as games here, as clients show them.
 */
const EXPANSION_TYPES: ReadonlySet<ContentType> = new Set([ContentType.Expansion, ContentType.DLC]);

/**
 * How many games and expansions `entries` hold (#1910). A game owned on two
 * platforms, or in two mediums, has an entry for each and is counted once.
 *
 * A game is an expansion only when every one of its entries is. One platform
 * can sell as a game what another has as an add-on, and an owner of the first
 * has a game they can play.
 */
export function countCollection(entries: Iterable<CountedEntry>): CollectionStats {
  const isExpansion = new Map<string, boolean>();

  for (const { platformGame } of entries) {
    // A product is no game (#1573). The read leaves its entry out already.
    if (platformGame === null) {
      continue;
    }

    const contentType = effectiveContentType(platformGame.contentType, platformGame.game.contentType);
    const soFar = isExpansion.get(platformGame.gameId) ?? true;

    isExpansion.set(platformGame.gameId, soFar && EXPANSION_TYPES.has(contentType));
  }

  const expansions = [...isExpansion.values()].filter(Boolean).length;

  return { expansions, games: isExpansion.size - expansions };
}
