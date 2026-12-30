import * as proto from '@boardgamesempire/proto-gateway';
import { bggNumberOf, formatBggId } from '../bgg-id';
import type { BggSearchType } from '../constants';
import {
  BGG_RPG_LINE_TYPE,
  BggLinkType,
  BggNameType,
  BggThingType,
  DEFAULT_BGG_SEARCH_TYPES,
  DEFAULT_EDITION_KEY,
} from '../constants';
import type {
  BggLink,
  BggName,
  BggRpgLine,
  BggRpgLineSearchItem,
  BggText,
  BggThing,
  BggThingId,
  BggThingSearchItem,
  BggVersion,
} from '../types';
import { decodeDescription, decodeText } from './decode-text';
import { toLanguageDataList } from './language.mapper';

/**
 * BGG `type` → the proto ContentTypes a thing of it can have, the usual one
 * first. A `boardgame` is a base game, or a bundle when it lists contents
 * (#1394). Video games and RPG items and issues fall through to UNSPECIFIED.
 * Every mapping below reads this one relation.
 */
const BGG_CONTENT_TYPES: Readonly<Record<string, readonly proto.ContentType[]>> = {
  [BggThingType.BoardGame]: [proto.ContentType.CONTENT_TYPE_BASE_GAME, proto.ContentType.CONTENT_TYPE_BUNDLE],
  [BggThingType.BoardGameExpansion]: [proto.ContentType.CONTENT_TYPE_EXPANSION],
  [BggThingType.BoardGameAccessory]: [proto.ContentType.CONTENT_TYPE_ACCESSORY],
};

/** The usual content type of a BGG thing type, without looking at its links. */
function usualContentType(type: string): proto.ContentType {
  return BGG_CONTENT_TYPES[type]?.[0] ?? proto.ContentType.CONTENT_TYPE_UNSPECIFIED;
}

/**
 * The content types BGG things of `thingTypes` map to, each once. A type the
 * map doesn't name is left out, since coverage never lists UNSPECIFIED.
 */
export function toContentTypes(thingTypes: readonly BggThingType[]): proto.ContentType[] {
  return [...new Set(thingTypes.flatMap((type) => BGG_CONTENT_TYPES[type] ?? []))];
}

/**
 * The BGG thing types among `thingTypes` whose content type is one of
 * `contentTypes`: what a search narrowed to those content types asks BGG
 * for. A bundle is a `boardgame` thing, so a Bundle filter asks for those and
 * the server keeps only the bundles among them (#1394). A content type no BGG
 * thing type maps to adds none.
 */
export function toThingTypes(
  contentTypes: readonly proto.ContentType[],
  thingTypes: readonly BggThingType[],
): BggThingType[] {
  return thingTypes.filter((type) => {
    return (BGG_CONTENT_TYPES[type] ?? []).some((contentType) => contentTypes.includes(contentType));
  });
}

/**
 * What a search with `filter` keeps, or nothing when BGG has nothing the
 * filter leaves (#1575). A list that is empty or not sent narrows nothing,
 * which is how the api asks for everything. Every thing search asks for is a
 * board game. An RPG line is a tabletop RPG and always a base game, so a
 * search for bundles or expansions alone keeps none.
 */
export function toSearchTypes(filter: proto.SearchFilter | undefined): BggSearchType[] {
  const contentTypes = filter?.contentTypes ?? [];
  const excludedGameTypes = filter?.excludedGameTypes ?? [];
  const gameTypes = filter?.gameTypes ?? [];
  const isWanted = (gameType: proto.GameType) =>
    (gameTypes.length === 0 || gameTypes.includes(gameType)) && !excludedGameTypes.includes(gameType);

  const types: BggSearchType[] = [];

  if (isWanted(proto.GameType.GAME_TYPE_BOARD_GAME)) {
    types.push(
      ...(contentTypes.length > 0 ? toThingTypes(contentTypes, DEFAULT_BGG_SEARCH_TYPES) : DEFAULT_BGG_SEARCH_TYPES),
    );
  }

  if (
    isWanted(proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME) &&
    (contentTypes.length === 0 || contentTypes.includes(proto.ContentType.CONTENT_TYPE_BASE_GAME))
  ) {
    types.push(BGG_RPG_LINE_TYPE);
  }

  return types;
}

const COMPLEXITY_WEIGHT_SCALE = 1000;

/** BGG's one platform: every game it sends is on it, and its platform list names it alone (#718). */
export const TABLETOP_PLATFORM: proto.PlatformData = {
  externalId: 'bgg-tabletop',
  name: 'Tabletop',
  abbreviation: 'TT',
  platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
};

/**
 * Picks the primary display name from a thing's `names` array, falling
 * back to the first entry if no primary is flagged. The value is as BGG sent
 * it, still encoded (#716).
 */
export function selectPrimaryName(names: readonly BggName[] | undefined): BggText | undefined {
  if (!names?.length) {
    return undefined;
  }

  const primary = names.find((n) => n.type === BggNameType.Primary);
  return (primary ?? names[0]).value;
}

/**
 * A name as trimmed, decoded text, or undefined when it's blank or absent. A
 * name the client parsed as a number or a boolean, such as "2048", is kept as
 * text (#716).
 */
export function normalizeTitle(value: BggText | undefined): string | undefined {
  const trimmed = decodeText(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A thing's title: its primary name, picked by type (#1082), or, when that's
 * blank, the first of its other names that isn't (#716).
 */
export function selectThingTitle(thing: Pick<BggThing, 'names'>): string {
  const primary = normalizeTitle(selectPrimaryName(thing.names));
  if (primary) {
    return primary;
  }

  for (const name of thing.names ?? []) {
    const normalized = normalizeTitle(name.value);
    if (normalized) {
      return normalized;
    }
  }

  return '';
}

/**
 * The id of the thing a link points at: links between games carry the bare
 * number of a thing (#1567). Undefined when the link has no valid id.
 */
function toLinkedThingId(link: Pick<BggLink, 'id'>): BggThingId | undefined {
  return formatBggId('thing', link.id);
}

/** Whether a link's `inbound`, as BGG sent it, says the link points back at this thing. */
export function isInbound(value: string | undefined): boolean {
  return value?.toLowerCase() === 'true';
}

/**
 * Extracts the BGG ids of every outbound expansion link on a thing.
 * Inbound links are excluded.
 */
export function getOutboundExpansionIds(thing: Pick<BggThing, 'links'>): BggThingId[] {
  return (thing.links ?? [])
    .filter((link) => link.type === BggLinkType.BoardGameExpansion && !isInbound(link.inbound))
    .flatMap((link) => toLinkedThingId(link) ?? []);
}

/**
 * The content type of a thing: its thing type's usual one, except that a
 * board game that lists contents is a bundle (#1394). Only a `boardgame`
 * thing: BGG expansions list contents too (an expansion that collects
 * others), and each would lose its add-on links as a bundle, so an expansion
 * stays an expansion.
 * Horizons of Spirit Island lists split-out packs and so imports as a bundle.
 * No route changes a content type yet, and each import writes this one to a
 * game that isn't frozen: a person's correction, kept across imports, is
 * #1447.
 */
function toContentType(thing: Pick<BggThing, 'id' | 'type' | 'links'>): proto.ContentType {
  if (thing.type === BggThingType.BoardGame && toContentExternalIds(thing).length > 0) {
    return proto.ContentType.CONTENT_TYPE_BUNDLE;
  }

  return usualContentType(thing.type);
}

/**
 * The BGG ids of a thing's links of one type and direction, in BGG order,
 * each once and never the thing itself. BGG can repeat a link or point one
 * back at its own item (#1392, #1394).
 */
function toLinkedExternalIds(
  thing: Pick<BggThing, 'id' | 'links'>,
  type: BggLinkType,
  direction: 'inbound' | 'outbound' | 'either',
): BggThingId[] {
  const ids = (thing.links ?? [])
    .filter(
      (link) => link.type === type && (direction === 'either' || isInbound(link.inbound) === (direction === 'inbound')),
    )
    .flatMap((link) => toLinkedThingId(link) ?? [])
    .filter((id) => id !== thing.id);

  return [...new Set(ids)];
}

/**
 * The BGG ids of every game a thing works with: its `boardgameintegration`
 * links.
 * BGG sends them outbound on both games, but the direction is not relied on
 * (#1392).
 */
function toWorksWithExternalIds(thing: Pick<BggThing, 'id' | 'links'>): BggThingId[] {
  return toLinkedExternalIds(thing, BggLinkType.BoardGameIntegration, 'either');
}

/** The BGG ids a bundle holds: its inbound `boardgamecompilation` links (#1394). */
function toContentExternalIds(thing: Pick<BggThing, 'id' | 'links'>): BggThingId[] {
  return toLinkedExternalIds(thing, BggLinkType.BoardGameCompilation, 'inbound');
}

/**
 * The BGG ids of the bundles a game is contained in: its outbound
 * `boardgamecompilation` links (#1394).
 */
function toBundleExternalIds(thing: Pick<BggThing, 'id' | 'links'>): BggThingId[] {
  return toLinkedExternalIds(thing, BggLinkType.BoardGameCompilation, 'outbound');
}

/**
 * The BGG ids of every base game a thing expands: its inbound expansion
 * links, in BGG order. An expansion that fits several base games lists each
 * one (#971).
 */
function toBaseGameExternalIds(thing: Pick<BggThing, 'links'>): BggThingId[] {
  return (thing.links ?? [])
    .filter((link) => link.type === BggLinkType.BoardGameExpansion && isInbound(link.inbound))
    .flatMap((link) => toLinkedThingId(link) ?? []);
}

function toSourceUrl(thing: Pick<BggThing, 'id' | 'type'>): string {
  const segment = thing.type === BggThingType.BoardGameExpansion ? 'boardgameexpansion' : 'boardgame';
  return `https://boardgamegeek.com/${segment}/${bggNumberOf(thing.id)}`;
}

function linksOfType(thing: Pick<BggThing, 'links'>, type: BggLinkType): BggLink[] {
  return (thing.links ?? []).filter((link) => link.type === type && !isInbound(link.inbound));
}

/**
 * A designer, artist, publisher, mechanic, category or family link: its id and
 * its name. A family's id is prefixed. The others stay BGG's bare number, since
 * nothing asks BGG for one by id (#1567).
 */
export interface NamedLink {
  externalId: string;
  name: string;
}

/**
 * The outbound links of `type`, each with its name trimmed and decoded. A link
 * whose name is blank or absent is skipped: the server matches people by name
 * and vocabulary entries by slug, so nameless links would all merge into one
 * record named "" (#716). `toExternalId` writes the link's id, and a link it
 * gives none for is skipped too.
 */
export function namedLinksOfType(
  thing: Pick<BggThing, 'links'>,
  type: BggLinkType,
  toExternalId: (id: number) => string | undefined = String,
): NamedLink[] {
  return linksOfType(thing, type).flatMap((link) => {
    const externalId = toExternalId(link.id);
    const name = normalizeTitle(link.value);
    return externalId && name ? [{ externalId, name }] : [];
  });
}

/**
 * The prefixes of BGG's family names that group related games, and the kind
 * each is sent as. BGG files most families under topics and its own metadata
 * (Theme, Components, Players, Admin and some forty more), which no
 * DataGateway sends: a family needs a kind, a series or a universe (#1395).
 */
export const BGG_FAMILY_KINDS: Readonly<Record<string, proto.FamilyKind>> = {
  Game: proto.FamilyKind.FAMILY_KIND_UNIVERSE,
  Series: proto.FamilyKind.FAMILY_KIND_SERIES,
  Setting: proto.FamilyKind.FAMILY_KIND_UNIVERSE,
};

/**
 * Maps a BGG family link to proto FamilyData, or to nothing when the family has
 * no kind. BGG encodes a sub-classification in the value's "<Prefix>: <name>"
 * prefix; the prefix is matched exactly, so "game:" and "Games:" are no kind,
 * and only a prefix in `BGG_FAMILY_KINDS` makes a family. The split is at the
 * first colon, so "Game: Star Wars: Rebellion" keeps its own colon. A family
 * with no name left after the prefix is no family. The name arrives decoded,
 * so the split sees the text a person reads (#716, #1395).
 */
export function toFamilyData({ externalId, name: value }: NamedLink): proto.FamilyData | undefined {
  const colonIndex = value.indexOf(':');
  if (colonIndex <= 0) {
    return undefined;
  }

  const prefix = value.slice(0, colonIndex).trim();
  const name = value.slice(colonIndex + 1).trim();
  const kind = Object.hasOwn(BGG_FAMILY_KINDS, prefix) ? BGG_FAMILY_KINDS[prefix] : undefined;

  return kind !== undefined && name ? { externalId, kind, name } : undefined;
}

/**
 * An image URL as BGG meant it: the parser leaves an `&amp;` in its query
 * encoded (#716). A blank one is left out.
 */
export function decodeUrl(value: string | undefined): string | undefined {
  return decodeText(value).trim() || undefined;
}

/**
 * Coerces BGG's "0 means unknown" sentinel on a player count, play time,
 * minimum age or average rating into undefined (#869, #880).
 */
export function coercePositive(value: number | undefined): number | undefined {
  return typeof value === 'number' && value > 0 ? value : undefined;
}

/**
 * Both ends of a range BGG sends, or neither when its minimum is above its
 * maximum (#869). BGG's data holds such pairs, and there's no telling which
 * end is wrong. Kept, a reversed play time fits filters the game can't, and
 * the api refuses one from any other writer. Swapping the ends is the other
 * reading, left for later.
 */
function orderedRange(min: number | undefined, max: number | undefined): [number | undefined, number | undefined] {
  return min !== undefined && max !== undefined && min > max ? [undefined, undefined] : [min, max];
}

/** A thing's player counts, each end unknown when BGG doesn't know it. */
function toPlayerCounts(thing: BggThing): Pick<proto.GameSearchData, 'minPlayers' | 'maxPlayers'> {
  const [minPlayers, maxPlayers] = orderedRange(coercePositive(thing.minplayers), coercePositive(thing.maxplayers));
  return { minPlayers, maxPlayers };
}

/**
 * A thing's play time in minutes. playingtime stands in for an end BGG
 * gives no minimum or maximum for.
 */
function toPlayTimes(thing: BggThing): Pick<proto.GameSearchData, 'minPlaytime' | 'maxPlaytime'> {
  const playingTime = coercePositive(thing.playingtime);
  const [minPlaytime, maxPlaytime] = orderedRange(
    coercePositive(thing.minplaytime) ?? playingTime,
    coercePositive(thing.maxplaytime) ?? playingTime,
  );
  return { minPlaytime, maxPlaytime };
}

/**
 * The year a game or an edition came out, unset when BGG doesn't know it: BGG
 * writes that as 0, and a version with no year at all reads as NaN. Negative
 * years are kept, since BGG uses them for games from before the common era
 * (#719, #870). Sent as 0, an undated game would read as a year, fail every
 * publish-year range, and be stored with it on import.
 */
export function toPublishYear(year: number | undefined): number | undefined {
  return Number.isInteger(year) && year !== 0 ? year : undefined;
}

/**
 * January 1st of a release's year, or nothing for a year before year 1, which
 * Postgres refuses as a date, failing the import (#870). The year is padded to
 * four digits, since `40-01-01` reads as 2040.
 */
function toReleaseDate(year: number | undefined): string | undefined {
  const known = toPublishYear(year);
  return known !== undefined && known > 0 ? `${String(known).padStart(4, '0')}-01-01` : undefined;
}

/**
 * Builds the synthetic Tabletop release used for search-context (and as
 * the fallback when no version data is available). Carries identity and
 * availability fields only — no edition data.
 */
function toSyntheticTabletopRelease(thing: Pick<BggThing, 'yearpublished'>): proto.GameReleaseData {
  return {
    externalId: DEFAULT_EDITION_KEY,
    platform: TABLETOP_PLATFORM,
    status: proto.ReleaseStatus.RELEASE_STATUS_RELEASED,
    releaseDate: toReleaseDate(thing.yearpublished),
    localizations: [],
    languages: [],
  } satisfies proto.GameReleaseData;
}

/**
 * Maps a single BGG version to a release. Edition-level overrides are
 * intentionally not populated — BGG versions don't expose differing
 * gameplay parameters.
 */
function toVersionRelease(version: BggVersion): proto.GameReleaseData {
  return {
    externalId: version.id,
    platform: TABLETOP_PLATFORM,
    status: proto.ReleaseStatus.RELEASE_STATUS_RELEASED,
    editionName: normalizeTitle(version.name),
    releaseYear: toPublishYear(version.yearpublished),
    releaseDate: toReleaseDate(version.yearpublished),
    // BGG versions are flat — no edition hierarchy.
    parentEditionExternalId: undefined,
    languages: toLanguageDataList(version.links),
    localizations: [],
  } satisfies proto.GameReleaseData;
}

/**
 * Builds the GameReleaseData[] payload for a thing. When BGG returns
 * version data, emits one release per version. Otherwise emits a single synthetic "default" release.
 */
function toReleases(thing: BggThing): proto.GameReleaseData[] {
  const versions = thing.versions ?? [];

  if (versions.length === 0) {
    return [toSyntheticTabletopRelease(thing)];
  }

  return versions.map(toVersionRelease).filter((r) => r);
}

/**
 * Maps a BGG search-result item to proto GameSearchData, filled in from its
 * thing when BGG answered for it.
 *
 * Search answers carry no thumbnail, rating, player counts or description.
 * `searchGames` asks for each item's thing and fills those in from it (#880).
 * The title and year stay as search found them, since the page was filtered
 * and built on them. With a thing, the content type is the thing's, so a
 * bundle such as Dominion: Big Box reads as one in search as it does on
 * import (#1394). The source URL follows the search item's type, and the
 * release is dated by search's year, so a result carries one year.
 * The title is the name BGG matched, which can be an alternate one; a blank
 * one takes the thing's.
 *
 * Without a thing, the result is as lean as search: `availableReleases` stays
 * empty, since search items have no release data.
 */
export function searchItemToGameSearchData(item: BggThingSearchItem, thing?: BggThing): proto.GameSearchData {
  // Trimmed; a blank one takes the thing's title below (#716).
  const title = normalizeTitle(item.name) ?? '';

  const found = {
    externalId: item.id,
    title,
    contentType: usualContentType(item.type),
    gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
    yearPublished: toPublishYear(item.yearpublished),
    sourceUrl: toSourceUrl({ id: item.id, type: item.type }),
    availablePlatforms: [TABLETOP_PLATFORM],
    availableReleases: [],
    // BGG names no game's id at another upstream (#925).
    crossReferences: [],
  } satisfies Omit<proto.GameSearchData, 'baseGameExternalIds'>;

  if (!thing) {
    // A search item carries no links, so it names no base game (#971).
    return { ...found, baseGameExternalIds: [] } satisfies proto.GameSearchData;
  }

  const fromThing = thingToGameSearchData(thing);

  return {
    ...fromThing,
    ...found,
    title: found.title || fromThing.title,
    // The thing's content type, so a bundle reads as one in search as on import (#1394).
    contentType: toContentType(thing),
    availableReleases: [toSyntheticTabletopRelease(item)],
  } satisfies proto.GameSearchData;
}

/**
 * Maps a fully-detailed BGG thing to lean GameSearchData: an expansion the
 * expansion lookup streams, or the details a search result is filled in from
 * (#880). Edition fields stay absent in search context — a synthetic
 * Tabletop release with identity and availability data only.
 */
export function thingToGameSearchData(thing: BggThing): proto.GameSearchData {
  const title = selectThingTitle(thing);

  return {
    externalId: thing.id,
    title,
    contentType: toContentType(thing),
    gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
    yearPublished: toPublishYear(thing.yearpublished),
    thumbnailUrl: decodeUrl(thing.thumbnail),
    sourceUrl: toSourceUrl(thing),
    averageRating: coercePositive(thing.statistics?.ratings?.average),
    ...toPlayerCounts(thing),
    ...toPlayTimes(thing),
    baseGameExternalIds: toBaseGameExternalIds(thing),
    summary: decodeDescription(thing.description),
    availablePlatforms: [TABLETOP_PLATFORM],
    availableReleases: [toSyntheticTabletopRelease(thing)],
    // BGG names no game's id at another upstream (#925).
    crossReferences: [],
  } satisfies proto.GameSearchData;
}

/**
 * Maps a fully-detailed BGG thing to the proto GameData consumed by the
 * import worker.
 *
 * BGG-specific notes:
 *  - `themes`, `ageRatings`, `dlc` are always empty.
 *  - `complexityWeight` is scaled by 1000 to fit the proto's int32 contract.
 *  - When BGG returns `versions` (thing endpoint called with versions=1),
 *    each becomes a GameReleaseData; otherwise a single synthetic "default"
 *    release is emitted.
 */
export function thingToGameData(thing: BggThing): proto.GameData {
  const title = selectThingTitle(thing);
  const ratings = thing.statistics?.ratings;

  const complexityWeight =
    typeof ratings?.averageweight === 'number'
      ? Math.round(ratings.averageweight * COMPLEXITY_WEIGHT_SCALE)
      : undefined;

  const designers: proto.PersonData[] = namedLinksOfType(thing, BggLinkType.BoardGameDesigner);
  const artists: proto.PersonData[] = namedLinksOfType(thing, BggLinkType.BoardGameArtist);
  const publishers: proto.PublisherData[] = namedLinksOfType(thing, BggLinkType.BoardGamePublisher);
  const mechanics: proto.MechanicData[] = namedLinksOfType(thing, BggLinkType.BoardGameMechanic);
  const categories: proto.CategoryData[] = namedLinksOfType(thing, BggLinkType.BoardGameCategory);
  const families = namedLinksOfType(thing, BggLinkType.BoardGameFamily, (id) => formatBggId('family', id)).flatMap(
    (link) => toFamilyData(link) ?? [],
  );

  return {
    externalId: thing.id,
    title,
    contentType: toContentType(thing),
    gameType: proto.GameType.GAME_TYPE_BOARD_GAME,

    description: decodeDescription(thing.description),
    yearPublished: toPublishYear(thing.yearpublished),
    thumbnailUrl: decodeUrl(thing.thumbnail),
    imageUrl: decodeUrl(thing.image),
    sourceUrl: toSourceUrl(thing),

    designers,
    artists,
    publishers,
    mechanics,
    categories,
    families,

    averageRating: coercePositive(ratings?.average),
    bayesRating: ratings?.bayesaverage,
    ratingsCount: ratings?.usersrated,
    ...toPlayerCounts(thing),
    ...toPlayTimes(thing),
    minAge: coercePositive(thing.minage),
    complexityWeight,

    baseGameExternalIds: toBaseGameExternalIds(thing),
    // BGG names no game's id at another upstream (#925).
    crossReferences: [],
    worksWithExternalIds: toWorksWithExternalIds(thing),
    contentExternalIds: toContentExternalIds(thing),
    bundleExternalIds: toBundleExternalIds(thing),

    platforms: [TABLETOP_PLATFORM],
    releases: toReleases(thing),

    themes: [],
    ageRatings: [],
    summary: undefined,

    metadataKeys: [],
    metadataValues: [],

    dlc: [],
  } satisfies proto.GameData;
}

/** What every form of an RPG line says of itself: a base game on Tabletop with a page of its own (#1575). */
function rpgLineIdentity(id: BggRpgLine['id']) {
  return {
    externalId: id,
    contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
    gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
    sourceUrl: `https://boardgamegeek.com/rpg/${bggNumberOf(id)}`,
    // BGG names no game's id at another upstream (#925).
    crossReferences: [],
    // BGG lists its items, which are products, and no game it belongs to.
    baseGameExternalIds: [],
  } satisfies Partial<proto.GameSearchData>;
}

/**
 * Maps an RPG line a search found to proto GameSearchData, filled in from the
 * line when BGG answered for it (#1575). The title stays the one search
 * matched, as a thing's does; a blank one takes the line's. It has no
 * release either way: a line's rules edition is a game of its own, and its
 * printings are product versions.
 */
export function rpgLineItemToGameSearchData(item: BggRpgLineSearchItem, line?: BggRpgLine): proto.GameSearchData {
  return {
    ...rpgLineIdentity(item.id),
    title: normalizeTitle(item.name) ?? (line ? selectThingTitle(line) : ''),
    yearPublished: toPublishYear(item.yearpublished),
    thumbnailUrl: decodeUrl(line?.thumbnail),
    summary: decodeDescription(line?.description),
    availablePlatforms: [TABLETOP_PLATFORM],
    availableReleases: [],
  } satisfies proto.GameSearchData;
}

/**
 * Maps an RPG line to the proto GameData the import worker reads (#1575). Its
 * data is the line's own, and none of its items'. It has no release (see
 * `rpgLineItemToGameSearchData`), and the import makes its Tabletop platform
 * game from `platforms`.
 */
export function rpgLineToGameData(line: BggRpgLine): proto.GameData {
  return {
    ...rpgLineIdentity(line.id),
    title: selectThingTitle(line),
    description: decodeDescription(line.description),
    thumbnailUrl: decodeUrl(line.thumbnail),
    imageUrl: decodeUrl(line.image),
    mechanics: namedLinksOfType({ links: line.mechanics }, BggLinkType.RpgMechanic),
    platforms: [TABLETOP_PLATFORM],
    releases: [],

    designers: [],
    artists: [],
    publishers: [],
    categories: [],
    families: [],
    worksWithExternalIds: [],
    contentExternalIds: [],
    bundleExternalIds: [],
    themes: [],
    ageRatings: [],
    metadataKeys: [],
    metadataValues: [],
    dlc: [],
  } satisfies proto.GameData;
}
