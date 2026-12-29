import type { PlatformType, Prisma } from '@bge/database';
import { ContentType, GameType } from '@bge/database';
import { toProtoContentType, toProtoGameType, toProtoPlatformType } from '@bge/gateway-registry';
import * as proto from '@boardgamesempire/proto-gateway';

/** A content type a search can be filtered by. Unknown names no kind of game, so it's never one. */
export type SearchableContentType = Exclude<ContentType, typeof ContentType.Unknown>;

export const SEARCHABLE_CONTENT_TYPES: readonly SearchableContentType[] = Object.values(ContentType).filter(
  (type): type is SearchableContentType => type !== ContentType.Unknown,
);

/**
 * What a search is narrowed to, in the server's terms (#713). A game matches
 * a list when it has any value the list names, and the filter when it
 * matches every list that names one. An empty, missing or null list doesn't
 * narrow: a WebSocket frame can send null, and validation lets it through.
 * The game type lists are the exception, resolved by
 * {@link resolveGameTypeFilter}.
 *
 * The publish year (#719), the player count and the play time in minutes
 * (#869) are inclusive ranges, either bound optional, and each narrows only
 * when a bound is given. A game with no known value is left out of a range
 * unless the range's include-unknown flag, such as `playTimeIncludeUnknown`,
 * is set.
 */
export interface GameSearchFilter {
  contentTypes?: SearchableContentType[] | null;
  excludedGameTypes?: GameType[] | null;
  gameTypes?: GameType[] | null;
  platformTypes?: PlatformType[] | null;
  playerCountIncludeUnknown?: boolean | null;
  playerCountMax?: number | null;
  playerCountMin?: number | null;
  playTimeIncludeUnknown?: boolean | null;
  playTimeMax?: number | null;
  playTimeMin?: number | null;
  publishYearIncludeUnknown?: boolean | null;
  publishYearMax?: number | null;
  publishYearMin?: number | null;
}

/** What a search leaves out when it names neither game type list (#1570). */
export const DEFAULT_EXCLUDED_GAME_TYPES: readonly GameType[] = [
  GameType.TabletopRolePlayingGame,
  GameType.TradingCardGame,
];

/** The game type lists a search runs with, each value once. */
export interface ResolvedGameTypeFilter {
  excludedGameTypes: GameType[];
  gameTypes: GameType[];
}

/**
 * The game type lists a search runs with (#1570). A request that names
 * neither gets the server's default; an empty list names it, so
 * `excludedGameTypes: []` searches everything. A null or missing list isn't
 * named. Both named both apply.
 */
export function resolveGameTypeFilter({ gameTypes, excludedGameTypes }: GameSearchFilter): ResolvedGameTypeFilter {
  const named = Array.isArray(gameTypes) || Array.isArray(excludedGameTypes);

  return {
    gameTypes: [...new Set(gameTypes ?? [])],
    excludedGameTypes: [...new Set(named ? (excludedGameTypes ?? []) : DEFAULT_EXCLUDED_GAME_TYPES)],
  };
}

/** A range's bounds as a proto range, or undefined when it gives neither. */
export function rangeOf(
  minimum: number | null | undefined,
  maximum: number | null | undefined,
  includeUnknown: boolean | null | undefined,
): proto.IntRange | undefined {
  const min = minimum ?? undefined;
  const max = maximum ?? undefined;

  if (min === undefined && max === undefined) {
    return undefined;
  }

  return {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ...(includeUnknown ? { includeUnknown: true } : {}),
  };
}

/** The filter's publish-year, player-count and play-time ranges, each undefined when it gives no bound. */
function filterRanges(filter: GameSearchFilter) {
  return {
    publishYear: rangeOf(filter.publishYearMin, filter.publishYearMax, filter.publishYearIncludeUnknown),
    playerCount: rangeOf(filter.playerCountMin, filter.playerCountMax, filter.playerCountIncludeUnknown),
    playTime: rangeOf(filter.playTimeMin, filter.playTimeMax, filter.playTimeIncludeUnknown),
  };
}

/** A range's match, widened to the games with no known value when the range includes unknown ones. */
const orUnknown = (
  { includeUnknown }: proto.IntRange,
  match: Prisma.GameWhereInput,
  unknown: Prisma.GameWhereInput,
): Prisma.GameWhereInput => (includeUnknown ? { OR: [match, unknown] } : match);

/**
 * Games that support every player count in `range` (#869). A bound alone is
 * one count, so a minimum of 5 means "supports 5". A null count fails its
 * comparison, so a game missing either is matched only as unknown.
 */
function supportsPlayerCount(range: proto.IntRange): Prisma.GameWhereInput {
  const lo = range.min ?? range.max;
  const hi = range.max ?? range.min;

  return orUnknown(
    range,
    { minPlayers: { lte: lo }, maxPlayers: { gte: hi } },
    { OR: [{ minPlayers: null }, { maxPlayers: null }] },
  );
}

/**
 * Games whose whole play time, in minutes, fits `range` (#869). A game with
 * one play time takes that long, so it stands in for the missing end, and
 * only a game with neither is unknown. A bound left out doesn't narrow that
 * side; with both, the game must meet each.
 */
function fitsPlayTime(range: proto.IntRange): Prisma.GameWhereInput {
  const { min, max } = range;
  const from: Prisma.GameWhereInput = {
    OR: [{ minPlayTime: { gte: min } }, { minPlayTime: null, maxPlayTime: { gte: min } }],
  };
  const upTo: Prisma.GameWhereInput = {
    OR: [{ maxPlayTime: { lte: max } }, { maxPlayTime: null, minPlayTime: { lte: max } }],
  };
  const match = min === undefined ? upTo : max === undefined ? from : { AND: [from, upTo] };

  return orUnknown(range, match, { minPlayTime: null, maxPlayTime: null });
}

const toSentGameType = (type: GameType): proto.GameType =>
  toProtoGameType(type) ?? proto.GameType.GAME_TYPE_UNSPECIFIED;

/**
 * The filter as the coordinator is sent it, or undefined when it names
 * nothing. A value with no proto equivalent is sent as unspecified, which
 * matches nothing, so its list still narrows.
 */
export function toProtoSearchFilter(filter: GameSearchFilter): proto.SearchFilter | undefined {
  const platformTypes = filter.platformTypes ?? [];
  const contentTypes = filter.contentTypes ?? [];
  const { publishYear, playerCount, playTime } = filterRanges(filter);

  const { gameTypes, excludedGameTypes } = resolveGameTypeFilter(filter);
  const lists = [platformTypes, contentTypes, gameTypes, excludedGameTypes];

  if (lists.every((list) => list.length === 0) && !publishYear && !playerCount && !playTime) {
    return undefined;
  }

  return {
    platformTypes: platformTypes.map(
      (type) => toProtoPlatformType(type) ?? proto.PlatformType.PLATFORM_TYPE_UNSPECIFIED,
    ),
    contentTypes: contentTypes.map((type) => toProtoContentType(type) ?? proto.ContentType.CONTENT_TYPE_UNSPECIFIED),
    gameTypes: gameTypes.map(toSentGameType),
    excludedGameTypes: excludedGameTypes.map(toSentGameType),
    ...(publishYear && { publishYear }),
    ...(playerCount && { playerCount }),
    ...(playTime && { playTime }),
  };
}

/**
 * The filter as conditions on the local search, by the same rule as every
 * DataGateway's results: a game matches platform types by the platforms it's
 * on, so one on none matches none, and a game with no known publish year,
 * player count or play time matches that range only when the range includes
 * unknown ones.
 *
 * Player count and play time read the game's own values, not the overrides
 * a platform game or a release can carry (#869). No DataGateway sends those
 * today, so import fills only the game's, and Prisma can't filter on the
 * override chain's coalesce (#896).
 */
export function localFilterConditions(filter: GameSearchFilter): Prisma.GameWhereInput[] {
  const platformTypes = filter.platformTypes ?? [];
  const contentTypes = filter.contentTypes ?? [];
  const { gameTypes, excludedGameTypes } = resolveGameTypeFilter(filter);

  return [
    ...(gameTypes.length > 0 ? [{ gameType: { in: gameTypes } }] : []),
    // `notIn` alone would drop the games with no game type, which stay (#1570).
    ...(excludedGameTypes.length > 0 ? [{ OR: [{ gameType: null }, { gameType: { notIn: excludedGameTypes } }] }] : []),
    ...(contentTypes.length > 0 ? [{ contentType: { in: contentTypes } }] : []),
    ...(platformTypes.length > 0
      ? [{ platformGames: { some: { platform: { platformType: { in: platformTypes } } } } }]
      : []),
    ...gameRangeConditions(filter),
  ];
}

/** The range fields of a {@link GameSearchFilter}, which a caller filtering games of its own can take alone. */
export type GameRangeFilter = Pick<
  GameSearchFilter,
  | 'publishYearMin'
  | 'publishYearMax'
  | 'publishYearIncludeUnknown'
  | 'playerCountMin'
  | 'playerCountMax'
  | 'playerCountIncludeUnknown'
  | 'playTimeMin'
  | 'playTimeMax'
  | 'playTimeIncludeUnknown'
>;

/**
 * The publish-year, player-count and play-time conditions on a game, in that
 * order, each present only when its range gives a bound: the range half of
 * {@link localFilterConditions}. The offered-games read nests them under an
 * offered entry's game, so a range means the same there as in a search
 * (#1187).
 */
export function gameRangeConditions(filter: GameRangeFilter): Prisma.GameWhereInput[] {
  const { publishYear, playerCount, playTime } = filterRanges(filter);
  const inRange: Prisma.GameWhereInput | undefined = publishYear && {
    publishYear: {
      ...(publishYear.min === undefined ? {} : { gte: publishYear.min }),
      ...(publishYear.max === undefined ? {} : { lte: publishYear.max }),
    },
  };

  return [
    ...(publishYear && inRange ? [orUnknown(publishYear, inRange, { publishYear: null })] : []),
    ...(playerCount ? [supportsPlayerCount(playerCount)] : []),
    ...(playTime ? [fitsPlayTime(playTime)] : []),
  ];
}
