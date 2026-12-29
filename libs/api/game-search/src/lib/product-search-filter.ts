import type { Prisma, ProductKind } from '@bge/database';
import type { GameSearchFilter } from './search-filter';
import { rangeOf, resolveGameTypeFilter } from './search-filter';

/**
 * A search for products as this server answers it (#1574): the title
 * text, the page, and the filters that apply to a product. The game type lists
 * are resolved as a game search's are, so one that names neither leaves out
 * tabletop RPGs and trading card games (#1570).
 */
export interface LocalProductSearchQuery extends Pick<
  GameSearchFilter,
  | 'excludedGameTypes'
  | 'gameTypes'
  | 'platformTypes'
  | 'publishYearIncludeUnknown'
  | 'publishYearMax'
  | 'publishYearMin'
> {
  offset: number;
  pageSize: number;
  productKinds?: ProductKind[] | null;
  query: string;
}

/** The publish-year condition, or none when neither bound is given. */
function publishYearCondition({
  publishYearIncludeUnknown,
  publishYearMax,
  publishYearMin,
}: LocalProductSearchQuery): Prisma.ProductWhereInput[] {
  const range = rangeOf(publishYearMin, publishYearMax, publishYearIncludeUnknown);
  if (!range) {
    return [];
  }

  const inRange: Prisma.ProductWhereInput = {
    publishYear: {
      ...(range.min === undefined ? {} : { gte: range.min }),
      ...(range.max === undefined ? {} : { lte: range.max }),
    },
  };

  return [range.includeUnknown ? { OR: [inRange, { publishYear: null }] } : inRange];
}

/**
 * The filter as conditions on main products on this server, by the rules
 * a game search applies to games (#1574): a product with no game type matches
 * no list of them and is left out by no exclusion, one with no platform
 * matches no platform types, and one with no known publish year matches that
 * range only when it includes unknown ones. An empty list adds nothing, so no
 * condition here is ever an `in: []`.
 */
export function productFilterConditions(query: LocalProductSearchQuery): Prisma.ProductWhereInput[] {
  const platformTypes = query.platformTypes ?? [];
  const kinds = query.productKinds ?? [];
  const { gameTypes, excludedGameTypes } = resolveGameTypeFilter(query);

  return [
    ...(gameTypes.length > 0 ? [{ gameType: { in: gameTypes } }] : []),
    // `notIn` alone would drop the products with no game type, which stay (#1570).
    ...(excludedGameTypes.length > 0 ? [{ OR: [{ gameType: null }, { gameType: { notIn: excludedGameTypes } }] }] : []),
    ...(platformTypes.length > 0 ? [{ platform: { is: { platformType: { in: platformTypes } } } }] : []),
    ...(kinds.length > 0 ? [{ kind: { in: kinds } }] : []),
    ...publishYearCondition(query),
  ];
}
