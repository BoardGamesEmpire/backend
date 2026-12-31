import { XMLParser } from 'fast-xml-parser';
import { formatBggId } from '../bgg-id';
import { BGG_RPG_LINE_TYPE, BggLinkType, BggNameType } from '../constants';
import { decodeText } from '../mappers/decode-text';
import { isInbound, toFamilyData } from '../mappers/game.mapper';
import type {
  BggFamily,
  BggId,
  BggIdScheme,
  BggLink,
  BggName,
  BggRatings,
  BggRpgLine,
  BggSearchItem,
  BggSearchResult,
  BggThing,
  BggThingId,
  BggUser,
  BggVersion,
} from '../types';

/** An element as the parser hands it over: attributes under `@_`, children by tag. */
type XmlElement = Record<string, unknown>;

/** The elements BGG may repeat, kept as arrays even when one arrives. */
const REPEATED = new Set(['item', 'name', 'link', 'version']);

/**
 * Reads BGG's XML and keeps its text as BGG sent it (#863): no value is
 * turned into a number or a boolean, so "007" stays "007", and no entity is
 * decoded, which the mappers do once for names and twice for descriptions
 * (#716). Leaving entities alone also means a DOCTYPE can't expand any.
 */
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  trimValues: true,
  isArray: (tagName, _jPath, _isLeafNode, isAttribute) => !isAttribute && REPEATED.has(tagName),
});

const asElement = (node: unknown): XmlElement | undefined =>
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- data from outside the process; parse it through a schema (#1322)
  typeof node === 'object' && node !== null && !Array.isArray(node) ? (node as XmlElement) : undefined;

const elements = (node: unknown): XmlElement[] =>
  Array.isArray(node) ? node.map(asElement).filter((each): each is XmlElement => each !== undefined) : [];

const attribute = (element: XmlElement | undefined, name: string): string | undefined => {
  const value = element?.[`@_${name}`];
  return typeof value === 'string' ? value : undefined;
};

const toNumber = (value: string | undefined): number | undefined => (value === undefined ? undefined : Number(value));

/** An item's id in the scheme that numbers it, or undefined when it has none BGG could have given (#1567). */
const idOf = <Scheme extends BggIdScheme>(item: XmlElement, scheme: Scheme): BggId<Scheme> | undefined =>
  formatBggId(scheme, Number(attribute(item, 'id')));

/** A child that carries its value in an attribute, such as `<yearpublished value="2012"/>`. */
const valueOf = (parent: XmlElement, tag: string): string | undefined => {
  const child = parent[tag];
  return attribute(asElement(Array.isArray(child) ? child[0] : child), 'value');
};

/** A child's text, such as `<thumbnail>https://…</thumbnail>`. */
const textOf = (parent: XmlElement, tag: string): string | undefined => {
  const child = parent[tag];

  if (typeof child === 'string') {
    return child;
  }

  const text = asElement(child)?.['#text'];
  return typeof text === 'string' ? text : undefined;
};

/** Every name with its type, in the order BGG sent them, or none when there's no `<name>`. */
const namesOf = (item: XmlElement): BggName[] | undefined =>
  item['name'] === undefined
    ? undefined
    : elements(item['name']).flatMap((name) => {
        const value = attribute(name, 'value');
        return value === undefined
          ? []
          : [{ type: attribute(name, 'type') ?? '', sortindex: toNumber(attribute(name, 'sortindex')), value }];
      });

/** The name BGG marks primary, or the first one when none is marked. */
const primaryNameOf = (item: XmlElement): string | undefined => {
  const names = namesOf(item);
  return (names?.find((name) => name.type === BggNameType.Primary) ?? names?.[0])?.value;
};

const toLink = (link: XmlElement): BggLink => ({
  type: attribute(link, 'type') ?? '',
  id: Number(attribute(link, 'id')),
  value: attribute(link, 'value'),
  inbound: attribute(link, 'inbound'),
});

const linksOf = (item: XmlElement): BggLink[] | undefined =>
  item['link'] === undefined ? undefined : elements(item['link']).map(toLink);

const toRatings = (ratings: XmlElement): BggRatings => ({
  average: toNumber(valueOf(ratings, 'average')),
  bayesaverage: toNumber(valueOf(ratings, 'bayesaverage')),
  usersrated: toNumber(valueOf(ratings, 'usersrated')),
  averageweight: toNumber(valueOf(ratings, 'averageweight')),
  numweights: toNumber(valueOf(ratings, 'numweights')),
});

/** A version, or undefined for one with no valid id, which no import could tell from another (#1567). */
const toVersion = (version: XmlElement): BggVersion | undefined => {
  const id = idOf(version, 'version');

  if (id === undefined) {
    return undefined;
  }

  return {
    type: attribute(version, 'type') ?? '',
    id,
    links: linksOf(version) ?? [],
    // An accessory's version has no `<name>`, but a `<canonicalname>` (#1580).
    name: primaryNameOf(version) ?? valueOf(version, 'canonicalname') ?? '',
    yearpublished: Number(valueOf(version, 'yearpublished')),
    productcode: valueOf(version, 'productcode') ?? '',
    width: Number(valueOf(version, 'width')),
    length: Number(valueOf(version, 'length')),
    depth: Number(valueOf(version, 'depth')),
    weight: Number(valueOf(version, 'weight')),
    format: valueOf(version, 'format'),
    isbn10: valueOf(version, 'isbn10'),
    isbn13: valueOf(version, 'isbn13'),
    pagecount: toNumber(valueOf(version, 'pagecount')),
    description: textOf(version, 'description'),
    thumbnail: textOf(version, 'thumbnail'),
    image: textOf(version, 'image'),
  };
};

/** A thing, or undefined for one with no valid id, which nothing could ask for again (#1567). */
const toThing = (item: XmlElement): BggThing | undefined => {
  const id = idOf(item, 'thing');

  if (id === undefined) {
    return undefined;
  }

  const statistics = asElement(item['statistics']);
  const ratings = statistics && asElement(statistics['ratings']);
  const versions = asElement(item['versions'])?.['item'];

  return {
    id,
    type: attribute(item, 'type') ?? '',
    thumbnail: textOf(item, 'thumbnail'),
    image: textOf(item, 'image'),
    description: textOf(item, 'description'),
    yearpublished: toNumber(valueOf(item, 'yearpublished')),
    datepublished: valueOf(item, 'datepublished'),
    minplayers: toNumber(valueOf(item, 'minplayers')),
    maxplayers: toNumber(valueOf(item, 'maxplayers')),
    playingtime: toNumber(valueOf(item, 'playingtime')),
    minplaytime: toNumber(valueOf(item, 'minplaytime')),
    maxplaytime: toNumber(valueOf(item, 'maxplaytime')),
    minage: toNumber(valueOf(item, 'minage')),
    names: namesOf(item),
    links: linksOf(item),
    statistics: statistics && { ratings: ratings && toRatings(ratings) },
    versions: versions === undefined ? undefined : elements(versions).flatMap((version) => toVersion(version) ?? []),
  };
};

/**
 * A search item, or undefined for one with no valid id. BGG numbers an RPG
 * line as a family and every other item as a thing, so the two can share a
 * number (#1567).
 */
const toSearchItem = (item: XmlElement): BggSearchItem | undefined => {
  const type = attribute(item, 'type') ?? '';
  const id = type === BGG_RPG_LINE_TYPE ? idOf(item, 'family') : idOf(item, 'thing');

  if (id === undefined) {
    return undefined;
  }

  return { id, type, name: primaryNameOf(item), yearpublished: toNumber(valueOf(item, 'yearpublished')) };
};

/**
 * The `<items>` element of a BGG answer. An answer without one, such as a
 * proxy's or a challenge's HTML page sent as 200, fails, so it never reads as
 * BGG finding nothing (#1082). An `<items>` with no attributes or children
 * parses as empty text, and is an empty element.
 */
const itemsOf = (xml: string): XmlElement => {
  const document = asElement(parser.parse(xml));
  const items = document?.['items'];

  if (items === '') {
    return {};
  }

  const element = asElement(items);

  if (element === undefined) {
    throw new Error('BGG answered without an <items> document');
  }

  return element;
};

/**
 * The things in a `/thing` answer. The fields mean what `bgg-ts-client`
 * 0.2.0's made them mean, except that text stays text (#863) and each name
 * keeps its type, so the mappers pick the primary one by its type (#1082).
 */
export function parseThings(xml: string): BggThing[] {
  return elements(itemsOf(xml)['item']).flatMap((item) => toThing(item) ?? []);
}

/**
 * The ids of the games a family item lists: its links marked `inbound="true"`
 * and typed `boardgamefamily`, in BGG's order, each once. The type names the
 * relation, not the member: the members are things (#1567). An id that isn't a
 * positive whole number is left out.
 */
const memberIdsOf = (item: XmlElement): BggThingId[] => {
  const ids = (linksOf(item) ?? [])
    .filter((link) => link.type === BggLinkType.BoardGameFamily && link.inbound === 'true')
    .flatMap((link) => formatBggId('thing', link.id) ?? []);

  return [...new Set(ids)];
};

/**
 * The families in a `/family` answer. The primary name is read first, and the
 * members only when its prefix makes the family a series or a universe: BGG
 * files its topics, such as Theme, as families too, some with thousands of
 * games, and a refused family costs one call and no member list (#1395, #1450).
 */
export function parseFamilies(xml: string): BggFamily[] {
  return elements(itemsOf(xml)['item']).flatMap((item) => {
    const id = idOf(item, 'family');

    if (id === undefined) {
      return [];
    }

    const name = primaryNameOf(item) ?? '';
    const listable = toFamilyData({ externalId: id, name: decodeText(name) }) !== undefined;

    return [{ id, name, memberIds: listable ? memberIdsOf(item) : [] }];
  });
}

/** An RPG line, or undefined for an item of another type or with no valid id (#1575). */
const toRpgLine = (item: XmlElement): BggRpgLine | undefined => {
  const id = idOf(item, 'family');

  if (id === undefined || attribute(item, 'type') !== BGG_RPG_LINE_TYPE) {
    return undefined;
  }

  // Filtered before they're read as links: a large line links over a thousand items.
  const mechanics = elements(item['link']).filter(
    (link) => attribute(link, 'type') === BggLinkType.RpgMechanic && !isInbound(attribute(link, 'inbound')),
  );

  return {
    id,
    thumbnail: textOf(item, 'thumbnail'),
    image: textOf(item, 'image'),
    description: textOf(item, 'description'),
    names: namesOf(item),
    mechanics: mechanics.map(toLink),
  };
};

/** The RPG lines in a `/family` answer to `type=rpg` (#1575). */
export function parseRpgLines(xml: string): BggRpgLine[] {
  return elements(itemsOf(xml)['item']).flatMap((item) => toRpgLine(item) ?? []);
}

/**
 * The things an RPG line lists, in a `/family` answer to `type=rpg`: its
 * inbound `rpg` links, each once and in BGG's order, which is by title with
 * magazine issues after the books (#1576). Undefined when BGG has no such line.
 *
 * Not every link names a thing: BGG also lists a line's settings and other
 * lines this way, under ids that are things too. Whoever fetches them tells the
 * two apart by the thing's own link back to the line.
 */
export function parseRpgLineItemIds(xml: string): BggThingId[] | undefined {
  const line = elements(itemsOf(xml)['item']).find(
    (item) => idOf(item, 'family') !== undefined && attribute(item, 'type') === BGG_RPG_LINE_TYPE,
  );

  if (line === undefined) {
    return undefined;
  }

  // Filtered before they're read as links: a large line links over a thousand items.
  const ids = elements(line['link'])
    .filter((link) => attribute(link, 'type') === BggLinkType.Rpg && isInbound(attribute(link, 'inbound')))
    .flatMap((link) => formatBggId('thing', Number(attribute(link, 'id'))) ?? []);

  return [...new Set(ids)];
}

/** A `/search` answer. `items` is absent when BGG matched nothing, as it was with `bgg-ts-client` (#967). */
export function parseSearch(xml: string): BggSearchResult {
  const items = itemsOf(xml);
  const found = items['item'];

  return {
    total: toNumber(attribute(items, 'total')) ?? 0,
    items: found === undefined ? undefined : elements(found).flatMap((item) => toSearchItem(item) ?? []),
  };
}

/**
 * A `/user` answer: the user, or undefined for a `<user>` whose `id` is
 * empty, as BGG's documentation shows an unknown name. Live, BGG answers an
 * unknown name with a 404 instead, which the client reads. An answer without a
 * `<user>` element, such as a proxy's HTML page sent as 200, fails, so it
 * never reads as an unknown user (#1226). So does a `<user>` with an id but
 * no name: the id says BGG found the account, so the answer is incomplete,
 * not a "no such user".
 */
export function parseUser(xml: string): BggUser | undefined {
  const document = asElement(parser.parse(xml));
  const user = document?.['user'];

  // A `<user>` with no attributes or children parses as empty text.
  if (user === '') {
    return undefined;
  }

  const element = asElement(user);

  if (element === undefined) {
    throw new Error('BGG answered without a <user> document');
  }

  const id = attribute(element, 'id');

  if (!id) {
    return undefined;
  }

  const name = attribute(element, 'name');

  if (!name) {
    throw new Error('BGG answered a <user> with an id but no name');
  }

  return { id, name };
}
