import * as proto from '@boardgamesempire/proto-gateway';
import { bggNumberOf, formatBggId } from '../bgg-id';
import { BggLinkType, BggThingType } from '../constants';
import type { BggThing, BggThingSearchItem, BggVersion } from '../types';
import { decodeDescription, decodeText } from './decode-text';
import {
  coercePositive,
  decodeUrl,
  namedLinksOfType,
  normalizeTitle,
  selectThingTitle,
  TABLETOP_PLATFORM,
  toPublishYear,
} from './game.mapper';
import { toLanguageDataList } from './language.mapper';

/** The things BGE takes as products: RPG books, accessories and magazine issues (#1576). */
export const PRODUCT_THING_TYPES = [BggThingType.RpgItem, BggThingType.RpgIssue] as const;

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
 * Whether a product filter can keep anything BGG has: every product is a
 * tabletop RPG's. Of a product filter, only game types, excluded game types and
 * publish year narrow here (#1576).
 */
export function keepsProducts(filter: proto.SearchFilter | undefined): boolean {
  const gameTypes = filter?.gameTypes ?? [];
  const rpg = proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME;

  return (gameTypes.length === 0 || gameTypes.includes(rpg)) && !(filter?.excludedGameTypes ?? []).includes(rpg);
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

const UNCATEGORIZED: Category = { kind: OTHER, role: SUPPORTS };
const ISSUE: Category = { kind: BOOK, role: ADDS };

/** A magazine issue is a book that adds. Otherwise the strongest role wins, and on a tie the first sent (#1576). */
function categoryOf(thing: BggThing): Category {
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

/** One link for each RPG line the thing names, all with its role. An item on no line has none (#1576). */
function toGameLinks(thing: BggThing, role: proto.ProductGameRole): proto.ProductGameLinkData[] {
  const links = namedLinksOfType(thing, BggLinkType.Rpg, (id) => formatBggId('family', id));
  const byId = new Map(links.map(({ externalId, name }) => [externalId, name]));

  return [...byId].map(([gameExternalId, gameTitle]) => ({ gameExternalId, gameTitle, role }));
}

/** The segment BGG's page URL takes for a thing of a type. */
const segmentOf = (type: string): 'rpgissue' | 'rpgitem' => (type === BggThingType.RpgIssue ? 'rpgissue' : 'rpgitem');

const toSourceUrl = (type: string, id: BggThing['id']): string =>
  `https://boardgamegeek.com/${segmentOf(type)}/${bggNumberOf(id)}`;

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
    sourceUrl: `https://boardgamegeek.com/${segmentOf(thing.type)}version/${bggNumberOf(version.id)}`,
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
    gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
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

  return {
    ...toProductBase(thing),
    description: toDescription(thing.description),
    imageUrl: decodeUrl(thing.image),
    designers: namedLinksOfType(thing, BggLinkType.RpgDesigner),
    artists: namedLinksOfType(thing, BggLinkType.RpgArtist),
    publishers: namedLinksOfType(thing, BggLinkType.RpgPublisher),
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

/**
 * A search result filled in from its thing. The title and year stay as search
 * found them, since the page was filtered on them. Without a thing it is sent
 * as found: an item's kind is Other, an issue's Book, and it names no game
 * (#1576).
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
      kind: item.type === BggThingType.RpgIssue ? BOOK : OTHER,
      gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      platform: TABLETOP_PLATFORM,
      gameLinks: [],
      versions: [],
    } satisfies proto.ProductSearchData;
  }

  const fromThing = thingToProductSearchData(thing);

  return { ...fromThing, ...found, title: found.title || fromThing.title } satisfies proto.ProductSearchData;
}
