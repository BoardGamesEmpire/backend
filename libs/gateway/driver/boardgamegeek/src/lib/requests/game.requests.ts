import { fromAbortable } from '@boardgamesempire/gateway-driver-contract';
import type * as proto from '@boardgamesempire/proto-gateway';
import { map } from 'rxjs/operators';
import { bggNumberOf, isBggId } from '../bgg-id';
import type { BggRequest } from '../client/bgg-client.interface';
import type { BggSearchType } from '../constants';
import { BGG_RPG_LINE_TYPE, BggThingType, DEFAULT_BGG_SEARCH_TYPES, DEFAULT_SEARCH_LIMIT } from '../constants';
import { toPublishYear } from '../mappers/game.mapper';
import type {
  BggFamily,
  BggFamilyId,
  BggRpgLine,
  BggRpgLineSearchItem,
  BggSearchItem,
  BggThing,
  BggThingId,
  BggThingSearchItem,
} from '../types';

/**
 * Common options for `/thing` endpoint requests.
 */
export interface ThingFetchOptions {
  /**
   * `stats=1` enables the `statistics.ratings` block — required for
   * full GameData mapping but unnecessary for lean expansion search
   * frames.
   */
  stats?: 0 | 1;

  /**
   * Restricts the response to the given thing types. BGG requires this
   * to disambiguate ids that exist across multiple domains.
   */
  types: readonly BggThingType[];

  /**
   * Request edition/version data (BGG `versions=1`).
   */
  versions?: 0 | 1;
}

/** An item a search answers with: a thing, or an RPG line (#1575). */
export type BggGameSearchItem = BggRpgLineSearchItem | BggThingSearchItem;

/** Whether an item is an RPG line rather than a thing (#1575). */
export const isRpgLineItem = (item: BggSearchItem): item is BggRpgLineSearchItem =>
  isBggId('family', item.id) && item.type === BGG_RPG_LINE_TYPE;

const isThingItem = (item: BggSearchItem): item is BggThingSearchItem => isBggId('thing', item.id);

/**
 * Search BGG for games matching a free-text query, keeping the types in
 * `keep`, and the games published within `publishYear` when it's given.
 *
 * When any thing type is kept, BGG is asked for base games and expansions
 * together. Asked for base games alone, it returns expansions labelled as base
 * games; asked for both, it answers an expansion twice, once under each label.
 * So the items are collapsed to one per game, then filtered to `keep` and to
 * the publish year, and only then paged, so that `offset` and `limit` count
 * distinct games that match (#777, #719).
 *
 * RPG lines are asked for only when they're kept. BGG lists them after every
 * thing, so things and lines are alternated before they're paged (#1575).
 *
 * BGG's `/search` endpoint does not paginate server-side; `offset` and
 * `limit` are applied client-side after the response is received.
 *
 * `fromAbortable` re-issues the underlying HTTP call on each subscription —
 * required so a 429 can be retried cleanly by re-subscribing — and
 * aborts it when the subscriber unsubscribes (#1082). The query goes to the
 * client as typed: the client encodes what it puts in the URL (#969).
 */
export function searchGamesRequest(
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT,
  offset = 0,
  keep: readonly BggSearchType[] = DEFAULT_BGG_SEARCH_TYPES,
  publishYear?: proto.IntRange,
): BggRequest<BggGameSearchItem[]> {
  const kept = new Set<string>(keep);
  const inYearRange = publishYearMatcher(publishYear);
  const type = [
    ...(keep.some((searchType) => searchType !== BGG_RPG_LINE_TYPE) ? DEFAULT_BGG_SEARCH_TYPES : []),
    ...(kept.has(BGG_RPG_LINE_TYPE) ? [BGG_RPG_LINE_TYPE] : []),
  ];

  return (client) =>
    fromAbortable((signal) => client.search.query({ query, type }, signal)).pipe(
      map((results) => {
        const games = collapseSearchItems(results.flatMap((result) => result.items ?? [])).filter(
          (item) => kept.has(item.type) && inYearRange(item),
        );

        return alternate(games.filter(isThingItem), games.filter(isRpgLineItem)).slice(offset, offset + limit);
      }),
    );
}

/**
 * Every product a search for `query` finds among `types` within `publishYear`,
 * each once, unpaged: the caller reports their number as the list's total
 * (#1576). Accessories and RPG items take turns, as games and RPG lines do, or
 * with `accessoriesLast` follow them (#1580). A magazine issue has no year in
 * search, so it counts as one with an unknown year.
 */
export function searchProductsRequest(
  query: string,
  types: readonly BggThingType[],
  publishYear?: proto.IntRange,
  accessoriesLast = false,
): BggRequest<BggThingSearchItem[]> {
  const inYearRange = publishYearMatcher(publishYear);
  const isAccessory = ({ type }: BggThingSearchItem) => type === BggThingType.BoardGameAccessory;

  return (client) =>
    fromAbortable((signal) => client.search.query({ query, type: [...types] }, signal)).pipe(
      map((results) => {
        const products = collapseSearchItems(results.flatMap((result) => result.items ?? []))
          .filter(isThingItem)
          .filter(inYearRange);

        const accessories = products.filter(isAccessory);
        const others = products.filter((item) => !isAccessory(item));

        return accessoriesLast ? [...others, ...accessories] : alternate(accessories, others);
      }),
    );
}

/** Items of `first` and `second` by turns, `first` leading, then what's left of the longer, each in its own order. */
function alternate<A, B>(first: readonly A[], second: readonly B[]): (A | B)[] {
  return [...first.flatMap((item, index) => [item, ...second.slice(index, index + 1)]), ...second.slice(first.length)];
}

/**
 * Whether an item falls within a publish-year range, both bounds inclusive.
 * An item with no year, which BGG writes as 0, matches only when the range
 * includes unknown ones. A range with no bound matches every item, as the
 * server reads it (#719).
 */
export function publishYearMatcher(
  range: proto.IntRange | undefined,
): (item: Pick<BggSearchItem, 'yearpublished'>) => boolean {
  const min = range?.min ?? undefined;
  const max = range?.max ?? undefined;

  if (min === undefined && max === undefined) {
    return () => true;
  }

  return (item) => {
    const year = toPublishYear(item.yearpublished);

    if (year === undefined) {
      return range?.includeUnknown === true;
    }

    return (min === undefined || year >= min) && (max === undefined || year <= max);
  };
}

/**
 * One entry per BGG id, at the position of that id's first copy. The id names
 * its scheme, so a thing and an RPG line with the same number both stay
 * (#1567). An id is an expansion when any copy is labelled one, since BGG also
 * answers expansions as base games (#777). Otherwise it keeps its first copy's
 * type.
 */
export function collapseSearchItems(items: readonly BggSearchItem[]): BggSearchItem[] {
  const byId = new Map<BggSearchItem['id'], BggSearchItem>();

  for (const item of items) {
    const first = byId.get(item.id);

    if (!first) {
      byId.set(item.id, item);
    } else if (item.type === BggThingType.BoardGameExpansion && first.type !== BggThingType.BoardGameExpansion) {
      byId.set(item.id, { ...first, type: BggThingType.BoardGameExpansion });
    }
  }

  return [...byId.values()];
}

/**
 * Fetch a single BGG thing by its id, or `undefined` when the id is
 * not present in BGG's catalog.
 */
export function fetchThingRequest(id: BggThingId, options: ThingFetchOptions): BggRequest<BggThing | undefined> {
  return (client) =>
    fromAbortable((signal) =>
      client.thing.query(
        {
          id: bggNumberOf(id),
          type: normalizeTypes(options.types),
          stats: options.stats,
          versions: options.versions,
        },
        signal,
      ),
    ).pipe(map((results) => results[0]));
}

/**
 * Fetch a family by its id, or `undefined` when BGG has no such family. The
 * answer lists the family's members only when it is a series or a universe
 * (#1450).
 */
export function fetchFamilyRequest(familyId: BggFamilyId): BggRequest<BggFamily | undefined> {
  return (client) =>
    fromAbortable((signal) => client.family.query({ id: bggNumberOf(familyId), type: 'boardgamefamily' }, signal)).pipe(
      map((families) => families[0]),
    );
}

/**
 * Fetch RPG lines by their ids in a single request, leaving out an id that
 * names none (#1575). The caller keeps to `MAX_THINGS_PER_BATCH`, as it does
 * for things.
 */
export function fetchRpgLinesRequest(ids: readonly BggFamilyId[]): BggRequest<BggRpgLine[]> {
  return (client) => fromAbortable((signal) => client.rpgLine.query({ id: ids.map(bggNumberOf) }, signal));
}

/**
 * The things an RPG line lists, or undefined when BGG has no such line. A large
 * line answers with over a thousand, so callers cache them (#1576).
 */
export function fetchRpgLineItemIdsRequest(id: BggFamilyId): BggRequest<BggThingId[] | undefined> {
  return (client) => fromAbortable((signal) => client.rpgLineItems.query({ id: bggNumberOf(id) }, signal));
}

/**
 * Fetch a batch of BGG things by ids in a single request.
 *
 * The caller is responsible for keeping `ids.length` at or below
 * `MAX_THINGS_PER_BATCH` — splitting larger lists is the orchestrator's
 * job (in the gateway service), so each batch can flow through its own
 * `BggService.call()` for independent retry treatment.
 */
export function fetchThingsRequest(ids: readonly BggThingId[], options: ThingFetchOptions): BggRequest<BggThing[]> {
  return (client) =>
    fromAbortable((signal) =>
      client.thing.query(
        {
          id: ids.map(bggNumberOf),
          type: normalizeTypes(options.types),
          stats: options.stats,
          versions: options.versions,
        },
        signal,
      ),
    );
}

/**
 * BGG accepts either a single string or an array for the `type`
 * parameter. We pick the more compact form when only one type is
 * needed.
 */
function normalizeTypes(types: readonly BggThingType[]): BggThingType | BggThingType[] {
  return types.length === 1 ? types[0] : [...types];
}

/**
 * Pure helper. Splits an array into fixed-size chunks. Returns `[]` for
 * empty input.
 */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) {
    throw new Error(`chunk size must be positive, got ${size}`);
  }

  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }

  return out;
}
