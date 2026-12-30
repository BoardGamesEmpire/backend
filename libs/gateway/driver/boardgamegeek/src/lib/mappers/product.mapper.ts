import * as proto from '@boardgamesempire/proto-gateway';
import { bggNumberOf, formatBggId } from '../bgg-id';
import { BggLinkType, BggThingType } from '../constants';
import type { BggThing, BggThingId, BggThingSearchItem, BggVersion } from '../types';
import { decodeDescription, decodeText } from './decode-text';
import {
  coercePositive,
  decodeUrl,
  isInbound,
  namedLinksOfType,
  normalizeTitle,
  selectThingTitle,
  TABLETOP_PLATFORM,
  toPublishYear,
} from './game.mapper';
import { toLanguageDataList } from './language.mapper';

/** A tabletop RPG's products: its books, accessories and magazine issues (#1576). */
export const RPG_PRODUCT_THING_TYPES = [BggThingType.RpgItem, BggThingType.RpgIssue] as const;

/** The things BGE takes as products: an RPG's, and board game accessories (#1580). */
export const PRODUCT_THING_TYPES = [...RPG_PRODUCT_THING_TYPES, BggThingType.BoardGameAccessory] as const;

interface Category {
  kind: proto.ProductKind;
  role: proto.ProductGameRole;
}

const { PRODUCT_KIND_ACCESSORY: ACCESSORY, PRODUCT_KIND_BOOK: BOOK, PRODUCT_KIND_OTHER: OTHER } = proto.ProductKind;
const {
  PRODUCT_GAME_ROLE_PLAYS: PLAYS,
  PRODUCT_GAME_ROLE_ADDS: ADDS,
  PRODUCT_GAME_ROLE_SUPPORTS: SUPPORTS,
} = proto.ProductGameRole;

/**
 * Whether a product filter keeps a game type. Of a product filter, only game
 * types, excluded game types and publish year narrow here (#1576).
 */
function wantsGameType(filter: proto.SearchFilter | undefined, gameType: proto.GameType): boolean {
  const gameTypes = filter?.gameTypes ?? [];

  return (
    (gameTypes.length === 0 || gameTypes.includes(gameType)) && !(filter?.excludedGameTypes ?? []).includes(gameType)
  );
}

/** Whether a filter keeps a tabletop RPG's products (#1576). */
export const keepsRpgProducts = (filter: proto.SearchFilter | undefined): boolean =>
  wantsGameType(filter, proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME);

/** Whether the kinds asked for, none meaning every kind, leave accessories in (#1580). */
export const asksForAccessories = (kinds: readonly proto.ProductKind[]): boolean =>
  kinds.length === 0 || kinds.includes(ACCESSORY);

/**
 * Whether a filter and the kinds asked for keep board game accessories: each is
 * a board game's, and of kind Accessory (#1580).
 */
export const keepsAccessories = (
  filter: proto.SearchFilter | undefined,
  kinds: readonly proto.ProductKind[],
): boolean => wantsGameType(filter, proto.GameType.GAME_TYPE_BOARD_GAME) && asksForAccessories(kinds);

/**
 * The thing types a product search asks for, none when BGG has nothing the
 * search can send. Beside an RPG's products, accessories are asked for whatever
 * the kinds, since a list's total counts what it has before them. Alone, kinds
 * that leave them out end the search (#1576, #1580).
 */
export function toProductThingTypes(
  filter: proto.SearchFilter | undefined,
  kinds: readonly proto.ProductKind[],
): BggThingType[] {
  if (!keepsRpgProducts(filter)) {
    return keepsAccessories(filter, kinds) ? [BggThingType.BoardGameAccessory] : [];
  }

  return [
    ...RPG_PRODUCT_THING_TYPES,
    ...(wantsGameType(filter, proto.GameType.GAME_TYPE_BOARD_GAME) ? [BggThingType.BoardGameAccessory] : []),
  ];
}

/** The strongest first: a product has one role, the strongest of its categories (#1576). */
const ROLE_STRENGTH: readonly proto.ProductGameRole[] = [PLAYS, ADDS, SUPPORTS];

/**
 * `rpgcategory` link ids to kind and role. By id, since BGG's editors can
 * rename a category. Alternate Rules adds rather than plays: a wrong Plays
 * would let a book supply a game at an event (#1576).
 */
const CATEGORIES: ReadonlyMap<number, Category> = new Map([
  [2083, { kind: BOOK, role: PLAYS }], // Core Rules (min needed to play)
  [2622, { kind: BOOK, role: PLAYS }], // Quick Start / Fast Play Rules
  [2084, { kind: BOOK, role: ADDS }], // Scenario / Adventure / Module
  [2108, { kind: BOOK, role: ADDS }], // Sourcebook (rules/options to enhance play)
  [2130, { kind: BOOK, role: ADDS }], // Alternate Rules (Variant Core Rules)
  [2107, { kind: BOOK, role: ADDS }], // Campaign Setting (game world)
  [2086, { kind: ACCESSORY, role: SUPPORTS }], // Accessory (dice, maps, screens, cards)
  [2139, { kind: BOOK, role: SUPPORTS }], // Non-Game Book (but RPG Related)
]);

const BOARD_GAME_ACCESSORY: Category = { kind: ACCESSORY, role: SUPPORTS };
const UNCATEGORIZED: Category = { kind: OTHER, role: SUPPORTS };
const ISSUE: Category = { kind: BOOK, role: ADDS };

/**
 * A board game accessory supports its games (#1580). A magazine issue is a book
 * that adds. Otherwise the strongest role wins, and on a tie the first sent
 * (#1576).
 */
function categoryOf(thing: BggThing): Category {
  if (thing.type === BggThingType.BoardGameAccessory) {
    return BOARD_GAME_ACCESSORY;
  }

  if (thing.type === BggThingType.RpgIssue) {
    return ISSUE;
  }

  const sent = (thing.links ?? [])
    .filter((link) => link.type === BggLinkType.RpgCategory)
    .map((link) => CATEGORIES.get(link.id) ?? UNCATEGORIZED);

  return (
    sent.reduce<Category | undefined>(
      (best, next) => (!best || ROLE_STRENGTH.indexOf(next.role) < ROLE_STRENGTH.indexOf(best.role) ? next : best),
      undefined,
    ) ?? UNCATEGORIZED
  );
}

/**
 * One link for each game the thing names, all with its role: an RPG item names
 * its lines (#1576), and an accessory, by inbound links, its board games
 * (#1580). A thing that names none has none.
 */
function toGameLinks(thing: BggThing, role: proto.ProductGameRole): proto.ProductGameLinkData[] {
  // `namedLinksOfType` reads outbound links only, so an accessory's are turned round first.
  const links =
    thing.type === BggThingType.BoardGameAccessory
      ? namedLinksOfType(
          {
            links: thing.links
              ?.filter((link) => isInbound(link.inbound))
              .map((link) => ({ ...link, inbound: undefined })),
          },
          BggLinkType.BoardGameAccessory,
          (id) => formatBggId('thing', id),
        )
      : namedLinksOfType(thing, BggLinkType.Rpg, (id) => formatBggId('family', id));
  const byId = new Map(links.map(({ externalId, name }) => [externalId, name]));

  return [...byId].map(([gameExternalId, gameTitle]) => ({ gameExternalId, gameTitle, role }));
}

/**
 * The segments of BGG's pages for a thing of a type and for its versions, and
 * the link types it names its credits by (#1576, #1580).
 */
const pagesOf = (type: string) => {
  if (type === BggThingType.BoardGameAccessory) {
    return {
      segment: 'boardgameaccessory',
      versionSegment: 'bgaccessoryversion',
      designers: BggLinkType.BoardGameDesigner,
      artists: BggLinkType.BoardGameArtist,
      publishers: BggLinkType.BoardGamePublisher,
    };
  }

  const segment = type === BggThingType.RpgIssue ? 'rpgissue' : 'rpgitem';

  return {
    segment,
    versionSegment: `${segment}version`,
    designers: BggLinkType.RpgDesigner,
    artists: BggLinkType.RpgArtist,
    publishers: BggLinkType.RpgPublisher,
  };
};

const toSourceUrl = (type: string, id: BggThing['id']): string =>
  `https://boardgamegeek.com/${pagesOf(type).segment}/${bggNumberOf(id)}`;

const gameTypeOf = (type: string): proto.GameType =>
  type === BggThingType.BoardGameAccessory
    ? proto.GameType.GAME_TYPE_BOARD_GAME
    : proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME;

/** The year BGG gives, else the year of an issue's publication date; 0 is unknown (#1576). */
function toYear(thing: BggThing): number | undefined {
  const published = /^(\d{4})-/.exec(thing.datepublished ?? '')?.[1];

  return toPublishYear(thing.yearpublished) ?? toPublishYear(published ? Number(published) : undefined);
}

/** Text decoded, or undefined when BGG sends it blank (#1576). */
const textOrUnset = (value: string | undefined): string | undefined => decodeText(value).trim() || undefined;

const toDescription = (value: string | undefined): string | undefined => decodeDescription(value)?.trim() || undefined;

/** BGG sends a version no publisher (#1576). */
function toVersionData(thing: BggThing, version: BggVersion, fallbackTitle: string): proto.ProductVersionData {
  return {
    externalId: version.id,
    title: normalizeTitle(version.name) ?? fallbackTitle,
    description: toDescription(version.description),
    yearPublished: toPublishYear(version.yearpublished),
    thumbnailUrl: decodeUrl(version.thumbnail),
    imageUrl: decodeUrl(version.image),
    sourceUrl: `https://boardgamegeek.com/${pagesOf(thing.type).versionSegment}/${bggNumberOf(version.id)}`,
    format: textOrUnset(version.format),
    isbn13: textOrUnset(version.isbn13),
    isbn10: textOrUnset(version.isbn10),
    pageCount: coercePositive(version.pagecount),
    productCode: textOrUnset(version.productcode),
    languages: toLanguageDataList(version.links),
    publishers: [],
  } satisfies proto.ProductVersionData;
}

/** What a list and a fetch both say of a thing. */
function toProductBase(thing: BggThing) {
  const { kind, role } = categoryOf(thing);
  const title = selectThingTitle(thing);

  return {
    externalId: thing.id,
    title,
    kind,
    gameType: gameTypeOf(thing.type),
    platform: TABLETOP_PLATFORM,
    yearPublished: toYear(thing),
    thumbnailUrl: decodeUrl(thing.thumbnail),
    sourceUrl: toSourceUrl(thing.type, thing.id),
    averageRating: coercePositive(thing.statistics?.ratings?.average),
    gameLinks: toGameLinks(thing, role),
    versions: (thing.versions ?? []).map((version) => toVersionData(thing, version, title)),
  };
}

/** A product in full, as FetchProduct answers it, with every version BGG knows (#1576). */
export function thingToProductData(thing: BggThing): proto.ProductData {
  const ratings = thing.statistics?.ratings;
  const pages = pagesOf(thing.type);

  return {
    ...toProductBase(thing),
    description: toDescription(thing.description),
    imageUrl: decodeUrl(thing.image),
    designers: namedLinksOfType(thing, pages.designers),
    artists: namedLinksOfType(thing, pages.artists),
    publishers: namedLinksOfType(thing, pages.publishers),
    bayesRating: coercePositive(ratings?.bayesaverage),
    ratingsCount: ratings?.usersrated,
  } satisfies proto.ProductData;
}

/** A product as a list sends it (#1576). */
export function thingToProductSearchData(thing: BggThing): proto.ProductSearchData {
  return {
    ...toProductBase(thing),
    summary: toDescription(thing.description),
  } satisfies proto.ProductSearchData;
}

/** The kind search alone says a thing is: an item's could be any, so Other (#1576). */
const kindWithoutDetails = (type: string): proto.ProductKind => {
  if (type === BggThingType.RpgIssue) {
    return BOOK;
  }

  return type === BggThingType.BoardGameAccessory ? ACCESSORY : OTHER;
};

/** The accessories a board game lists, each once and in BGG's order (#1580). */
export function getAccessoryIds(game: BggThing): BggThingId[] {
  const ids = (game.links ?? [])
    .filter((link) => link.type === BggLinkType.BoardGameAccessory && !isInbound(link.inbound))
    .flatMap((link) => formatBggId('thing', link.id) ?? []);

  return [...new Set(ids)];
}

/**
 * A search result filled in from its thing. The title and year stay as search
 * found them, since the page was filtered on them. Without a thing it is sent
 * as found: an item's kind is Other, an issue's Book, an accessory's Accessory,
 * and it names no game (#1576, #1580).
 */
export function searchItemToProductSearchData(item: BggThingSearchItem, thing?: BggThing): proto.ProductSearchData {
  const found = {
    externalId: item.id,
    title: normalizeTitle(item.name) ?? '',
    yearPublished: toPublishYear(item.yearpublished),
    sourceUrl: toSourceUrl(item.type, item.id),
  };

  if (!thing) {
    return {
      ...found,
      kind: kindWithoutDetails(item.type),
      gameType: gameTypeOf(item.type),
      platform: TABLETOP_PLATFORM,
      gameLinks: [],
      versions: [],
    } satisfies proto.ProductSearchData;
  }

  const fromThing = thingToProductSearchData(thing);

  return { ...fromThing, ...found, title: found.title || fromThing.title } satisfies proto.ProductSearchData;
}
