import type { Prisma, Upstream } from '@bge/database';
import { ADD_ON_CONTENT_TYPES, ContentType } from '@bge/database';
import type { StoredCrossReference } from './cross-references';

/** A game as one DataGateway describes it, in the terms the server stores (#927). */
export interface IncomingGame {
  /** As stored; Unknown when not known. */
  contentType: ContentType;

  crossReferences: readonly StoredCrossReference[];
  externalId: string;
  gatewayId: string;

  /** The DataGateway's own. */
  upstream: Upstream | null;
}

/**
 * The stored game an incoming one is, if any. `refused` means that something
 * matches, but linking it would be wrong or a guess: import creates a game, and
 * search says it isn't in the catalog (#927).
 *
 * - `several`: more than one game matches, and nothing says which is right.
 * - `other-item-linked`: the game is linked to a different item at this
 *   DataGateway, or at one of the same upstream.
 * - `add-on-mismatch`: one of the two is an add-on and the other isn't.
 */
export type GameMatch =
  | { gameId: string; kind: 'match' }
  | { gameIds: string[]; kind: 'refused'; reason: 'add-on-mismatch' | 'other-item-linked' | 'several' }
  | { kind: 'none' };

/** What the match reads of each DataGateway link it finds. */
const FOUND_LINK = {
  gameId: true,
  game: {
    select: {
      contentType: true,
      // Every link, not only those found: the one that refuses a match is
      // often one no query looks for.
      gameSources: { select: { externalId: true, gatewayId: true, gateway: { select: { upstream: true } } } },
    },
  },
} satisfies Prisma.GameSourceSelect;

type FoundGame = Prisma.GameSourceGetPayload<{ select: typeof FOUND_LINK }>['game'];

/**
 * The game in the game catalog that `incoming` is, by its ids at the upstreams
 * (#927): one linked to an item it names, one whose DataGateway link names it,
 * or one another DataGateway of its upstream brought under the same external
 * ID. Import and search both ask here, so a result said to be in the catalog is
 * one an import would link to.
 *
 * Doesn't look for the DataGateway's own link to the item: the caller has, and
 * found none. A link counts whether or not its DataGateway is enabled.
 *
 * Each way to match is a query of its own, since each then uses an index.
 * Joined by `OR`, they make Postgres read every DataGateway link on the server,
 * and a search asks this for each result. They run one after another, because
 * an import asks on its transaction's client, which has one connection.
 */
export async function findMatchingGame(
  db: Pick<Prisma.TransactionClient, 'gameSource'>,
  incoming: IncomingGame,
): Promise<GameMatch> {
  const games = new Map<string, FoundGame>();
  for (const links of linksToLookFor(incoming)) {
    const found = await db.gameSource.findMany({
      where: { ...links, game: { is: { deletedAt: null } } },
      select: FOUND_LINK,
    });

    for (const { game, gameId } of found) {
      games.set(gameId, game);
    }
  }

  const gameIds = [...games.keys()];
  const [match] = games;
  if (match === undefined) {
    return { kind: 'none' };
  }

  if (games.size > 1) {
    return { gameIds, kind: 'refused', reason: 'several' };
  }

  const [gameId, game] = match;
  const otherItemLinked = game.gameSources.some(
    ({ externalId, gateway, gatewayId }) =>
      externalId !== incoming.externalId &&
      (gatewayId === incoming.gatewayId || (incoming.upstream !== null && gateway.upstream === incoming.upstream)),
  );
  if (otherItemLinked) {
    return { gameIds, kind: 'refused', reason: 'other-item-linked' };
  }

  if (isAddOnMismatch(game.contentType, incoming.contentType)) {
    return { gameIds, kind: 'refused', reason: 'add-on-mismatch' };
  }

  return { gameId, kind: 'match' };
}

/** Each way a DataGateway link can say its game is the incoming one; empty when there is none. */
function linksToLookFor({ crossReferences, externalId, upstream }: IncomingGame): Prisma.GameSourceWhereInput[] {
  const idsNamed = new Map<Upstream, string[]>();
  for (const named of crossReferences) {
    idsNamed.set(named.upstream, [...(idsNamed.get(named.upstream) ?? []), named.itemId]);
  }

  const toItemsNamed = [...idsNamed].map(([namedUpstream, ids]) => ({
    externalId: { in: ids },
    gateway: { is: { upstream: namedUpstream } },
  }));

  // No cross-reference can name an item of a DataGateway without an upstream,
  // and no other DataGateway shares its external IDs.
  if (upstream === null) {
    return toItemsNamed;
  }

  return [
    ...toItemsNamed,
    { crossReferences: { some: { itemId: externalId, upstream } } },
    { externalId, gateway: { is: { upstream } } },
  ];
}

/** True when one is an add-on and the other isn't. An unknown content type could be either. */
function isAddOnMismatch(stored: ContentType, sent: ContentType): boolean {
  return (
    stored !== ContentType.Unknown &&
    sent !== ContentType.Unknown &&
    ADD_ON_CONTENT_TYPES.has(stored) !== ADD_ON_CONTENT_TYPES.has(sent)
  );
}
