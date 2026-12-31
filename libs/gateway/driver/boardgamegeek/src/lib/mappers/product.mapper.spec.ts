import * as proto from '@boardgamesempire/proto-gateway';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseThings } from '../client/bgg-xml';
import { BggLinkType, BggThingType } from '../constants';
import type { BggLink, BggThing } from '../types';
import { TABLETOP_PLATFORM } from './game.mapper';
import {
  getAccessoryIds,
  PRODUCT_THING_TYPES,
  searchItemToProductSearchData,
  thingToProductData,
  thingToProductSearchData,
} from './product.mapper';

const { PRODUCT_KIND_ACCESSORY: ACCESSORY, PRODUCT_KIND_BOOK: BOOK, PRODUCT_KIND_OTHER: OTHER } = proto.ProductKind;
const {
  PRODUCT_GAME_ROLE_PLAYS: PLAYS,
  PRODUCT_GAME_ROLE_ADDS: ADDS,
  PRODUCT_GAME_ROLE_SUPPORTS: SUPPORTS,
} = proto.ProductGameRole;

const fixture = (name: string): BggThing =>
  parseThings(readFileSync(join(__dirname, 'fixtures', `${name}.xml`), 'utf8'))[0];

const category = (id: number): BggLink => ({ type: BggLinkType.RpgCategory, id, value: `category ${id}` });
const lineLink = (id: number): BggLink => ({ type: BggLinkType.Rpg, id, value: `line ${id}` });

const item = (links: BggLink[], rest: Partial<BggThing> = {}): BggThing => ({
  id: 'thing:1',
  type: BggThingType.RpgItem,
  names: [{ type: 'primary', value: 'A book' }],
  links: [lineLink(118267), ...links],
  ...rest,
});

const roleOf = (data: proto.ProductData) => [data.kind, data.gameLinks.map((link) => link.role)];

describe('the product mapper (#1576)', () => {
  it('takes RPG items, magazine issues and accessories', () => {
    expect(PRODUCT_THING_TYPES).toEqual([BggThingType.RpgItem, BggThingType.RpgIssue, BggThingType.BoardGameAccessory]);
  });

  // The insert supports Wingspan and three of its relatives (#1580).
  it('sends a Supports link for each game an accessory names', () => {
    const accessory = thingToProductData(fixture('thing-385692'));

    expect(accessory).toMatchObject({
      externalId: 'thing:385692',
      kind: ACCESSORY,
      gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
      platform: TABLETOP_PLATFORM,
      sourceUrl: 'https://boardgamegeek.com/boardgameaccessory/385692',
      publishers: [{ externalId: expect.any(String), name: 'The GiftForge' }],
    });
    expect(accessory.gameLinks).toEqual(
      [
        ['thing:266192', 'Wingspan'],
        ['thing:366161', 'Wingspan Asia'],
        ['thing:290448', 'Wingspan: European Expansion'],
        ['thing:300580', 'Wingspan: Oceania Expansion'],
      ].map(([gameExternalId, gameTitle]) => ({ gameExternalId, gameTitle, role: SUPPORTS })),
    );
  });

  // BGG names an accessory's version under `canonicalname` (#1580).
  it('names an accessory’s version by what BGG calls it, on BGG’s page for it', () => {
    // The recorded one repeats its product's title, which a version with no
    // name takes anyway.
    const xml = readFileSync(join(__dirname, 'fixtures', 'thing-385692.xml'), 'utf8').replace(
      /(<canonicalname value=")[^"]*/,
      '$1GiftForge Insert, birch',
    );
    const [version] = thingToProductData(parseThings(xml)[0]).versions;

    expect(version).toMatchObject({
      externalId: 'version:656946',
      title: 'GiftForge Insert, birch',
      sourceUrl: 'https://boardgamegeek.com/bgaccessoryversion/656946',
    });
  });

  // A game names its accessories outbound, and an accessory its games inbound.
  it('reads an accessory’s credits, its games from inbound links and a game’s accessories from outbound ones', () => {
    const link = (type: BggLinkType, id: number, inbound?: string): BggLink => ({
      type,
      id,
      value: `linked ${id}`,
      inbound,
    });
    const thing: BggThing = {
      id: 'thing:1',
      type: BggThingType.BoardGameAccessory,
      names: [{ type: 'primary', value: 'A tray' }],
      links: [
        link(BggLinkType.BoardGameDesigner, 2),
        link(BggLinkType.BoardGameArtist, 3),
        link(BggLinkType.BoardGameAccessory, 10, 'true'),
        link(BggLinkType.BoardGameAccessory, 10, 'true'),
        link(BggLinkType.BoardGameAccessory, 20),
        link(BggLinkType.BoardGameAccessory, 20),
      ],
    };

    const data = thingToProductData(thing);

    expect(data.designers).toEqual([{ externalId: '2', name: 'linked 2' }]);
    expect(data.artists).toEqual([{ externalId: '3', name: 'linked 3' }]);
    expect(data.gameLinks).toEqual([{ gameExternalId: 'thing:10', gameTitle: 'linked 10', role: SUPPORTS }]);
    expect(getAccessoryIds(thing)).toEqual(['thing:20']);
  });

  it('keeps an accessory search found without details as one', () => {
    const found = searchItemToProductSearchData({
      id: 'thing:385692',
      type: BggThingType.BoardGameAccessory,
      name: 'An insert',
    });

    expect(found).toMatchObject({
      kind: ACCESSORY,
      gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
      sourceUrl: 'https://boardgamegeek.com/boardgameaccessory/385692',
    });
  });

  // By category id, since BGG's editors can rename a category.
  it.each([
    ['Core Rules', 2083, BOOK, PLAYS],
    ['Quick Start', 2622, BOOK, PLAYS],
    ['Scenario / Adventure / Module', 2084, BOOK, ADDS],
    ['Sourcebook', 2108, BOOK, ADDS],
    ['Alternate Rules', 2130, BOOK, ADDS],
    ['Campaign Setting', 2107, BOOK, ADDS],
    ['Accessory', 2086, ACCESSORY, SUPPORTS],
    ['Non-Game Book', 2139, BOOK, SUPPORTS],
    ['a category not listed', 9999, OTHER, SUPPORTS],
  ])('reads %s as its kind and role', (_name, id, kind, role) => {
    expect(roleOf(thingToProductData(item([category(id)])))).toEqual([kind, [role]]);
  });

  it('reads an item with no category as Other, supporting', () => {
    expect(roleOf(thingToProductData(item([])))).toEqual([OTHER, [SUPPORTS]]);
  });

  it.each([
    ['Core Rules + Accessory', [2083, 2086], BOOK, PLAYS],
    ['Accessory + Core Rules', [2086, 2083], BOOK, PLAYS],
    ['Accessory + Sourcebook', [2086, 2108], BOOK, ADDS],
    ['Accessory + Non-Game Book, a tie, takes the first', [2086, 2139], ACCESSORY, SUPPORTS],
    ['Non-Game Book + Accessory, a tie, takes the first', [2139, 2086], BOOK, SUPPORTS],
    ['a category not listed + Accessory, a tie, takes the first', [9999, 2086], OTHER, SUPPORTS],
  ])('takes the strongest role of %s, and its kind', (_name, ids, kind, role) => {
    expect(roleOf(thingToProductData(item(ids.map(category))))).toEqual([kind, [role]]);
  });

  it('reads a magazine issue as a book that adds, whatever its categories', () => {
    const issue = item([category(2083)], { type: BggThingType.RpgIssue });

    expect(roleOf(thingToProductData(issue))).toEqual([BOOK, [ADDS]]);
  });

  it('links each of an item’s lines once, under the line’s id and name, all with its role', () => {
    const links = thingToProductData(
      item([category(2084), lineLink(118267), lineLink(17181), { ...lineLink(5), inbound: 'true' }]),
    ).gameLinks;

    expect(links).toEqual([
      { gameExternalId: 'family:118267', gameTitle: 'line 118267', role: ADDS },
      { gameExternalId: 'family:17181', gameTitle: 'line 17181', role: ADDS },
    ]);
  });

  it('links no game for an item on no line', () => {
    expect(thingToProductData(item([category(2083)], { links: [category(2083)] })).gameLinks).toEqual([]);
  });

  it('names a version with a blank name after its product', () => {
    const blank = {
      id: 'version:7' as const,
      type: 'rpgitemversion',
      name: ' ',
      links: [],
      productcode: '',
      yearpublished: 0,
      width: 0,
      length: 0,
      depth: 0,
      weight: 0,
    };

    expect(thingToProductData(item([], { versions: [blank] })).versions[0].title).toBe('A book');
  });

  it('leaves unknown version facts unset', () => {
    const [version] = thingToProductData(
      item([], {
        versions: [
          {
            id: 'version:7',
            type: 'rpgitemversion',
            name: 'Unknown',
            links: [],
            productcode: '',
            format: '',
            isbn10: '',
            isbn13: ' ',
            pagecount: 0,
            description: '',
            thumbnail: '',
            yearpublished: 0,
            width: 0,
            length: 0,
            depth: 0,
            weight: 0,
          },
        ],
      }),
    ).versions;

    expect(version).toEqual({
      externalId: 'version:7',
      title: 'Unknown',
      sourceUrl: 'https://boardgamegeek.com/rpgitemversion/7',
      languages: [],
      publishers: [],
    });
  });

  it('maps the core rulebook', () => {
    const { description, versions, ...data } = thingToProductData(fixture('thing-472443'));

    expect(data).toEqual({
      externalId: 'thing:472443',
      title: 'Dungeon Crawler Carl Role Playing Game Core Rulebook: World Dungeon Floors 3-5',
      kind: BOOK,
      gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
      platform: TABLETOP_PLATFORM,
      yearPublished: 2026,
      thumbnailUrl: expect.stringContaining('pic9844037'),
      imageUrl: expect.stringContaining('pic9844037'),
      sourceUrl: 'https://boardgamegeek.com/rpgitem/472443',
      designers: [{ externalId: '774', name: 'Matt Hyra' }],
      artists: [{ externalId: '89716', name: 'Luciano Fleitas' }],
      publishers: [{ externalId: '28072', name: 'Renegade Game Studios' }],
      ratingsCount: 0,
      gameLinks: [
        { gameExternalId: 'family:118267', gameTitle: 'Dungeon Crawler Carl Role Playing Game', role: PLAYS },
      ],
    });
    expect(description).toContain('Compete for fame');
    expect(versions).toHaveLength(2);
    expect(versions[0]).toEqual({
      externalId: 'version:804155',
      title: 'First Printing',
      yearPublished: 2026,
      thumbnailUrl: expect.stringContaining('pic9628164'),
      imageUrl: expect.stringContaining('pic9628164'),
      sourceUrl: 'https://boardgamegeek.com/rpgitemversion/804155',
      format: 'hardcover',
      isbn13: '9781957311869',
      pageCount: 648,
      productCode: 'RGS01186',
      languages: [{ iso6393: 'eng', iso6391: 'en', name: 'English' }],
      publishers: [],
    });
  });

  it('maps a magazine issue, dated by its publication date', () => {
    const data = thingToProductData(fixture('issue-361225'));

    expect(data).toMatchObject({
      externalId: 'thing:361225',
      title: 'd12 Monthly (Issue 1 - May 2021)',
      kind: BOOK,
      yearPublished: 2021,
      sourceUrl: 'https://boardgamegeek.com/rpgissue/361225',
      gameLinks: [{ gameExternalId: 'family:17181', gameTitle: 'Dungeons & Dragons (5th Edition)', role: ADDS }],
    });
    // Rated by no one: an average of 0 is no rating.
    expect(data.averageRating).toBeUndefined();
    expect(data.versions.map((version) => version.sourceUrl)).toEqual([
      'https://boardgamegeek.com/rpgissueversion/627314',
      'https://boardgamegeek.com/rpgissueversion/609459',
    ]);
  });

  it('sends a rating once someone has rated', () => {
    expect(thingToProductData(fixture('thing-472442'))).toMatchObject({ averageRating: 4.625, ratingsCount: 4 });
  });

  it('sends a list the same product, with its summary', () => {
    const full = thingToProductData(fixture('thing-482291'));
    const listed = thingToProductSearchData(fixture('thing-482291'));

    expect(listed).toMatchObject({
      externalId: full.externalId,
      title: full.title,
      kind: ACCESSORY,
      gameType: full.gameType,
      platform: TABLETOP_PLATFORM,
      yearPublished: 2026,
      sourceUrl: full.sourceUrl,
      gameLinks: full.gameLinks,
    });
    expect(listed.summary).toBe(full.description);
    expect(listed.versions).toEqual(full.versions);
  });

  describe('a search result', () => {
    const found = { id: 'thing:482291' as const, type: BggThingType.RpgItem, name: 'IWKYM Dice Tray' };

    it('keeps the name search matched, and takes the rest from the thing', () => {
      const data = searchItemToProductSearchData({ ...found, yearpublished: 2026 }, fixture('thing-482291'));

      expect(data).toMatchObject({ title: 'IWKYM Dice Tray', kind: ACCESSORY, yearPublished: 2026 });
      expect(data.gameLinks).toHaveLength(1);
    });

    // The page was filtered on search's year, so the result carries that one.
    it('keeps search’s year, which an issue has none of', () => {
      const data = searchItemToProductSearchData(
        { id: 'thing:361225', type: BggThingType.RpgIssue, name: 'd12 Monthly' },
        fixture('issue-361225'),
      );

      expect(data.yearPublished).toBeUndefined();
    });

    it.each([
      [BggThingType.RpgItem, OTHER, 'rpgitem'],
      [BggThingType.RpgIssue, BOOK, 'rpgissue'],
    ])('with no details, sends a %s as found, with no links', (type, kind, segment) => {
      expect(searchItemToProductSearchData({ ...found, type })).toEqual({
        externalId: 'thing:482291',
        title: 'IWKYM Dice Tray',
        kind,
        gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
        platform: TABLETOP_PLATFORM,
        sourceUrl: `https://boardgamegeek.com/${segment}/482291`,
        gameLinks: [],
        versions: [],
      });
    });
  });
});
