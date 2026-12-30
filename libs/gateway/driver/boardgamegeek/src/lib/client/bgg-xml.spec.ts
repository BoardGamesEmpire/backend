import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFamilies, parseRpgLineItemIds, parseRpgLines, parseSearch, parseThings, parseUser } from './bgg-xml';

/**
 * A live `thing` answer from 2026-10-22, trimmed to one game (Tzolk'in): its
 * polls and accessory links removed, and 2 of its 23 versions kept.
 */
const TZOLKIN_XML = readFileSync(join(__dirname, '../mappers/fixtures/thing-126163.xml'), 'utf8');

const thingXml = (inner: string) =>
  `<?xml version="1.0" encoding="utf-8"?><items termsofuse="https://boardgamegeek.com/xmlapi/termsofuse">` +
  `<item type="boardgame" id="1">${inner}</item></items>`;

describe('parseThings', () => {
  describe("Tzolk'in's answer", () => {
    const [thing] = parseThings(TZOLKIN_XML);

    it('reads the thing, and each name with its type', () => {
      expect(thing.id).toBe('thing:126163');
      expect(thing.type).toBe('boardgame');
      expect(thing.names?.[0]).toEqual({ type: 'primary', sortindex: 1, value: 'Tzolk&#039;in: The Mayan Calendar' });
      expect(thing.names?.slice(1).every((name) => name.type === 'alternate')).toBe(true);
      expect(thing.yearpublished).toBe(2012);
    });

    // The mappers decode it, once for names and twice for descriptions. A
    // parser that decoded too would make that three times (#716).
    it('leaves the description exactly as BGG encoded it', () => {
      const sent = /<description>([\s\S]*?)<\/description>/.exec(TZOLKIN_XML)?.[1].trim();

      expect(thing.description).toBe(sent);
      expect(thing.description).toContain('&amp;');
    });

    it('reads its ratings as numbers', () => {
      expect(thing.statistics?.ratings?.averageweight).toBe(3.6623);
      expect(typeof thing.statistics?.ratings?.average).toBe('number');
    });

    it('reads its links, and its versions with their own links', () => {
      expect(thing.links).toContainEqual(expect.objectContaining({ type: 'boardgameexpansion', id: 134380 }));
      expect(thing.versions).toHaveLength(2);
      expect(thing.versions?.[0].links.length).toBeGreaterThan(0);
    });
  });

  // BGG's text arrives as BGG sent it. The old client's parser turned text
  // that looked like a number or a boolean into one, and back again lost
  // "007" and "1e3", and dropped an alternate name of "0" (#863).
  describe('text that looks like a number or a boolean (#863)', () => {
    const [thing] = parseThings(
      thingXml(
        '<name type="primary" sortindex="1" value="007"/>' +
          '<name type="alternate" sortindex="1" value="1e3"/>' +
          '<name type="alternate" sortindex="1" value="2.0"/>' +
          '<name type="alternate" sortindex="1" value="true"/>' +
          '<name type="alternate" sortindex="1" value="0"/>' +
          '<link type="boardgamepublisher" id="5" value="1830"/>',
      ),
    );

    it('keeps a name as BGG sent it', () => {
      expect(thing.names?.map((name) => name.value)).toEqual(['007', '1e3', '2.0', 'true', '0']);
    });

    it('keeps a link value as BGG sent it', () => {
      expect(thing.links).toEqual([{ type: 'boardgamepublisher', id: 5, value: '1830', inbound: undefined }]);
    });
  });

  // BGG's order is the only thing that puts the primary name first; the
  // type says which it is (#1082).
  it('keeps the type of a primary name that comes after an alternate one', () => {
    const [thing] = parseThings(
      thingXml(
        '<name type="alternate" sortindex="1" value="Tikal (DE)"/><name type="primary" sortindex="1" value="Tikal"/>',
      ),
    );

    expect(thing.names).toEqual([
      { type: 'alternate', sortindex: 1, value: 'Tikal (DE)' },
      { type: 'primary', sortindex: 1, value: 'Tikal' },
    ]);
  });

  it('names a version by its primary name, wherever BGG puts it', () => {
    const [thing] = parseThings(
      thingXml(
        '<versions><item type="boardgameversion" id="9">' +
          '<name type="alternate" value="Second"/><name type="primary" value="First edition"/>' +
          '</item></versions>',
      ),
    );

    expect(thing.versions?.[0].name).toBe('First edition');
  });

  // Things, versions and families are numbered separately, so each id names its
  // scheme. A link keeps the bare number, since its type names no scheme.
  it('reads a thing and its version with ids of their own schemes, and a link with a bare number (#1567)', () => {
    const [thing] = parseThings(
      thingXml(
        '<link type="boardgamepublisher" id="9" value="A publisher"/>' +
          '<versions><item type="boardgameversion" id="9"><name type="primary" value="First edition"/></item></versions>',
      ),
    );

    expect([thing.id, thing.versions?.[0].id, thing.links?.[0].id]).toEqual(['thing:1', 'version:9', 9]);
  });

  it('reads a version with no year, or a year before year 1, without failing (#870)', () => {
    const [thing] = parseThings(
      thingXml(
        '<versions><item type="boardgameversion" id="1"/>' +
          '<item type="boardgameversion" id="2"><yearpublished value="-2200"/></item></versions>',
      ),
    );

    expect(thing.versions?.map(({ yearpublished }) => yearpublished)).toEqual([Number.NaN, -2200]);
  });

  it('leaves out a thing or a version with no valid id (#1567)', () => {
    const things = parseThings(
      '<items termsofuse=""><item type="boardgame"/><item type="boardgame" id="x"/>' +
        '<item type="boardgame" id="1"><versions><item type="boardgameversion"/><item type="boardgameversion" id="0"/>' +
        '<item type="boardgameversion" id="9"/></versions></item></items>',
    );

    expect(things.map(({ id }) => id)).toEqual(['thing:1']);
    expect(things[0].versions?.map(({ id }) => id)).toEqual(['version:9']);
  });

  it('reads an answer with no thing as none', () => {
    expect(parseThings('<?xml version="1.0" encoding="utf-8"?><items termsofuse=""></items>')).toEqual([]);
    expect(parseThings('<items></items>')).toEqual([]);
  });

  // A proxy or a challenge page can answer 200 in BGG's place. It is a
  // failure, never BGG finding nothing (#1082).
  it.each([
    [
      'an HTML page',
      '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><p>Checking</p></body></html>',
    ],
    ['an empty body', ''],
    [
      'another XML document',
      '<?xml version="1.0"?><errors><error><message>Rate limit exceeded</message></error></errors>',
    ],
  ])('refuses %s', (_kind, body) => {
    expect(() => parseThings(body)).toThrow('BGG answered without an <items> document');
  });
});

describe('parseSearch', () => {
  it('reads each item with its name and its year', () => {
    const result = parseSearch(
      '<?xml version="1.0" encoding="utf-8"?><items total="2" termsofuse="">' +
        '<item type="boardgame" id="126163"><name type="primary" value="Tzolk&#039;in: The Mayan Calendar"/>' +
        '<yearpublished value="2012" /></item>' +
        '<item type="boardgameexpansion" id="143065"><name type="primary" value="2048"/></item>' +
        '</items>',
    );

    expect(result).toEqual({
      total: 2,
      items: [
        { id: 'thing:126163', type: 'boardgame', name: 'Tzolk&#039;in: The Mayan Calendar', yearpublished: 2012 },
        { id: 'thing:143065', type: 'boardgameexpansion', name: '2048', yearpublished: undefined },
      ],
    });
  });

  // BGG names a search item by the name the query matched, so an item found
  // by an alternate name carries only that one (#1082).
  it('names an item by its alternate name when it has no primary one, and leaves a nameless item unnamed', () => {
    const result = parseSearch(
      '<items total="2" termsofuse="">' +
        '<item type="boardgame" id="54"><name type="alternate" value="Tikal (DE)"/></item>' +
        '<item type="boardgame" id="55"></item>' +
        '</items>',
    );

    expect(result.items?.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: 'thing:54', name: 'Tikal (DE)' },
      { id: 'thing:55', name: undefined },
    ]);
  });

  // BGG numbers RPG lines as families and everything else search finds as
  // things, so one search can hold both under one number (#1567).
  it('reads an RPG line as a family, and any other item as a thing (#1567)', () => {
    const result = parseSearch(
      '<items total="3" termsofuse="">' +
        '<item type="videogame" id="118267"><name type="primary" value="A video game"/></item>' +
        '<item type="rpg" id="118267"><name type="primary" value="Dungeon Crawler Carl Role Playing Game"/></item>' +
        '<item type="rpgitem" id="7"><name type="primary" value="A starter set"/></item>' +
        '</items>',
    );

    expect(result.items?.map(({ id }) => id)).toEqual(['thing:118267', 'family:118267', 'thing:7']);
  });

  it('leaves out an item with no valid id (#1567)', () => {
    const result = parseSearch(
      '<items total="3" termsofuse="">' +
        '<item type="boardgame"><name type="primary" value="No id"/></item>' +
        '<item type="boardgame" id="abc"><name type="primary" value="A bad id"/></item>' +
        '<item type="boardgame" id="13"><name type="primary" value="Catan"/></item>' +
        '</items>',
    );

    expect(result.items?.map(({ id }) => id)).toEqual(['thing:13']);
  });

  it('refuses an answer that is not an <items> document (#1082)', () => {
    expect(() => parseSearch('<html><body>Service unavailable</body></html>')).toThrow(
      'BGG answered without an <items> document',
    );
  });

  it('reads an answer with no item as no items', () => {
    expect(parseSearch('<?xml version="1.0" encoding="utf-8"?><items total="0" termsofuse=""></items>')).toEqual({
      total: 0,
      items: undefined,
    });
    expect(parseSearch('<items></items>')).toEqual({ total: 0, items: undefined });
  });
});

// The answers are built from BGG's documented `user` shape, not recorded (#1226).
describe('parseUser', () => {
  const userXml = (attributes: string) =>
    `<?xml version="1.0" encoding="utf-8"?><user ${attributes} termsofuse="https://boardgamegeek.com/xmlapi/termsofuse"><firstname value="Ada" /></user>`;

  it('reads the id and the name as BGG wrote them', () => {
    expect(parseUser(userXml('id="1234567" name="BGFan"'))).toEqual({ id: '1234567', name: 'BGFan' });
  });

  it('keeps text as sent: no number conversion, no entity decoding', () => {
    expect(parseUser(userXml('id="007" name="A&amp;B"'))).toEqual({ id: '007', name: 'A&amp;B' });
  });

  it('reads a user element with an empty id as no user', () => {
    expect(parseUser(userXml('id=""'))).toBeUndefined();
  });

  it('reads a user element with no id as no user', () => {
    expect(parseUser(userXml(''))).toBeUndefined();
  });

  it('reads a user element with an empty id and a name, as BGG echoes an unknown username, as no user', () => {
    expect(parseUser(userXml('id="" name="nobody"'))).toBeUndefined();
  });

  // An id means BGG found the account, so a missing name is an incomplete
  // answer; reading it as no user would tell the person a real username is unknown.
  it('fails on a user element with an id and no name', () => {
    expect(() => parseUser(userXml('id="5"'))).toThrow('BGG answered a <user> with an id but no name');
  });

  it('fails on a user element with an id and an empty name', () => {
    expect(() => parseUser(userXml('id="5" name=""'))).toThrow('BGG answered a <user> with an id but no name');
  });

  it('fails on an answer with no user element, so a proxy page never reads as an unknown user', () => {
    expect(() => parseUser('<html><body>Please wait</body></html>')).toThrow('BGG answered without a <user> document');
  });
});

/** A `/family` answer holding one family item of `inner`'s name and links. */
const familyXml = (inner: string, id = 60542) =>
  `<?xml version="1.0" encoding="utf-8"?><items termsofuse="https://boardgamegeek.com/xmlapi/termsofuse">` +
  `<item type="boardgamefamily" id="${id}">${inner}</item></items>`;

const member = (id: number) => `<link type="boardgamefamily" id="${id}" value="Member ${id}" inbound="true"/>`;

describe('parseFamilies (#1450)', () => {
  // Reads the answer recorded live from BGG, so it fails until that is recorded.
  it("reads the recorded answer for Tzolk'in's family: its id, its prefixed name and its members", () => {
    const [family] = parseFamilies(
      readFileSync(join(__dirname, '../../testing/fixtures/family__id=60542__type=boardgamefamily.xml'), 'utf8'),
    );

    expect(family.id).toBe('family:60542');
    expect(family.name).toMatch(/^Game: Tzolk/);
    expect([...family.memberIds].sort()).toEqual([
      'thing:126163',
      'thing:134380',
      'thing:142580',
      'thing:143065',
      'thing:149801',
    ]);
  });

  it('reads the families in an answer, each with its id, its name as sent and its members in BGG’s order', () => {
    expect(
      parseFamilies(
        familyXml(`<name type="primary" sortindex="1" value="Game: Tzolk&#039;in"/>${member(7)}${member(3)}`),
      ),
    ).toEqual([{ id: 'family:60542', name: 'Game: Tzolk&#039;in', memberIds: ['thing:7', 'thing:3'] }]);
  });

  it('reads the primary name when an alternate one comes first', () => {
    const [family] = parseFamilies(
      familyXml(
        '<name type="alternate" sortindex="1" value="Theme: Not This One"/>' +
          '<name type="primary" sortindex="1" value="Series: Catan"/>' +
          member(1),
      ),
    );

    expect(family.name).toBe('Series: Catan');
    expect(family.memberIds).toEqual(['thing:1']);
  });

  it('counts a member the links repeat once', () => {
    const [family] = parseFamilies(
      familyXml(`<name type="primary" sortindex="1" value="Game: Catan"/>${member(5)}${member(6)}${member(5)}`),
    );

    expect(family.memberIds).toEqual(['thing:5', 'thing:6']);
  });

  it('counts only the links that point at a member, those marked inbound', () => {
    const [family] = parseFamilies(
      familyXml(
        '<name type="primary" sortindex="1" value="Game: Catan"/>' +
          '<link type="boardgamefamily" id="8" value="Not a member"/>' +
          member(9),
      ),
    );

    expect(family.memberIds).toEqual(['thing:9']);
  });

  // BGG files its topics, Theme and Components among them, as families too, and
  // some hold thousands of games: their members are never collected (#1395).
  it.each(['Theme: Colonial', 'Components: Hexagonal Tiles', 'Admin: Better Description Needed', 'No prefix at all'])(
    'collects no member of %p, which is no series or universe',
    (name) => {
      const [family] = parseFamilies(
        familyXml(`<name type="primary" sortindex="1" value="${name}"/>${member(1)}${member(2)}`),
      );

      expect(family).toEqual({ id: 'family:60542', name, memberIds: [] });
    },
  );

  it('reads the name before it decides, so an encoded prefix is read as the text a person reads', () => {
    const [family] = parseFamilies(
      familyXml(`<name type="primary" sortindex="1" value="Series&#58; Catan"/>${member(1)}`),
    );

    expect(family.memberIds).toEqual(['thing:1']);
  });

  it('reads an item with no name as one with no members', () => {
    expect(parseFamilies(familyXml(member(1)))).toEqual([{ id: 'family:60542', name: '', memberIds: [] }]);
  });

  it('leaves out a member whose id is not a positive whole number', () => {
    const [family] = parseFamilies(
      familyXml(
        `<name type="primary" sortindex="1" value="Game: Catan"/>${member(4)}` +
          '<link type="boardgamefamily" id="abc" value="x" inbound="true"/>' +
          '<link type="boardgamefamily" id="-3" value="x" inbound="true"/>',
      ),
    );

    expect(family.memberIds).toEqual(['thing:4']);
  });

  it('leaves out a family with no valid id (#1567)', () => {
    const families = parseFamilies(
      '<items termsofuse=""><item type="boardgamefamily"/><item type="boardgamefamily" id="x"/>' +
        '<item type="boardgamefamily" id="0"/><item type="boardgamefamily" id="60542"/></items>',
    );

    expect(families.map(({ id }) => id)).toEqual(['family:60542']);
  });

  it('reads an answer with no item as no families', () => {
    expect(parseFamilies('<?xml version="1.0" encoding="utf-8"?><items termsofuse=""></items>')).toEqual([]);
  });

  it('fails on an answer with no items document, so a proxy page never reads as no family', () => {
    expect(() => parseFamilies('<html><body>Please wait</body></html>')).toThrow('BGG answered without an <items>');
  });
});

/** A `/family` answer to `type=rpg` holding one item of `inner`. */
const rpgLineXml = (inner: string, attributes = 'type="rpg" id="118267"') =>
  `<?xml version="1.0" encoding="utf-8"?><items termsofuse="https://boardgamegeek.com/xmlapi/termsofuse">` +
  `<item ${attributes}>${inner}</item></items>`;

describe('parseRpgLines (#1575)', () => {
  it("reads the recorded answer for the Dungeon Crawler Carl line, without the line's items", () => {
    const lines = parseRpgLines(
      readFileSync(join(__dirname, '../../testing/fixtures/family__id=118267__type=rpg.xml'), 'utf8'),
    );

    expect(lines).toEqual([
      {
        id: 'family:118267',
        names: [{ type: 'primary', sortindex: 1, value: 'Dungeon Crawler Carl Role Playing Game' }],
        description: expect.stringMatching(/^Compete for fame/),
        image: expect.stringMatching(/^https:.*pic9634448\.jpg$/),
        thumbnail: expect.stringMatching(/^https:.*pic9634448\.jpg$/),
        mechanics: [
          { type: 'rpgmechanic', id: 2122, value: 'Dice (Various)', inbound: undefined },
          { type: 'rpgmechanic', id: 2096, value: 'Level Based (Earn XP and level up)', inbound: undefined },
          { type: 'rpgmechanic', id: 2094, value: 'Skill Based (buy or gain skills)', inbound: undefined },
        ],
      },
    ]);
  });

  it('keeps the outbound mechanic links alone, not a system, a family, an item or an inbound link', () => {
    const [line] = parseRpgLines(
      rpgLineXml(
        '<link type="rpg" id="1" value="Core Rulebook" inbound="true"/>' +
          '<link type="rpgsystem" id="2" value="D&amp;D 5E Game System"/>' +
          '<link type="rpgfamily" id="3" value="Dungeons &amp; Dragons"/>' +
          '<link type="rpgmechanic" id="4" value="Pointing here" inbound="true"/>' +
          '<link type="rpgmechanic" id="2088" value="Dice (Primarily d20)"/>',
      ),
    );

    expect(line.mechanics.map(({ id }) => id)).toEqual([2088]);
  });

  it('keeps text as sent, since the mapper decodes it (#716, #863)', () => {
    const [line] = parseRpgLines(
      rpgLineXml('<name type="primary" sortindex="1" value="D&amp;D"/><description>a&amp;mdash;b</description>'),
    );

    expect(line.names?.[0].value).toBe('D&amp;D');
    expect(line.description).toBe('a&amp;mdash;b');
  });

  it('reads several lines from one answer', () => {
    const lines = parseRpgLines(
      '<items termsofuse=""><item type="rpg" id="118267"/><item type="rpg" id="17181"/></items>',
    );

    expect(lines.map(({ id }) => id)).toEqual(['family:118267', 'family:17181']);
  });

  it.each([
    ['another type of family', 'type="boardgamefamily" id="60542"'],
    ['no valid id', 'type="rpg" id="0"'],
  ])('leaves out an item with %s', (_label, attributes) => {
    expect(parseRpgLines(rpgLineXml('<name type="primary" value="X"/>', attributes))).toEqual([]);
  });

  it('reads an answer with no item as no lines', () => {
    expect(parseRpgLines('<items termsofuse="https://boardgamegeek.com/xmlapi/termsofuse"></items>')).toEqual([]);
  });

  it('fails on an answer with no items document, so a proxy page never reads as no line', () => {
    expect(() => parseRpgLines('<html><body>Please wait</body></html>')).toThrow('BGG answered without an <items>');
  });
});

// RPG books, magazine issues and a line's item list, from live answers of
// 2026-12-29, trimmed (#1576).
describe('reading products (#1576)', () => {
  const fixture = (name: string) => readFileSync(join(__dirname, '../mappers/fixtures', `${name}.xml`), 'utf8');

  it('reads what a version says of its format, ISBNs, pages, pictures and description', () => {
    const [book] = parseThings(fixture('thing-472443'));

    expect(book.versions).toHaveLength(2);
    expect(book.versions?.[0]).toMatchObject({
      id: 'version:804155',
      name: 'First Printing',
      format: 'hardcover',
      isbn13: '9781957311869',
      isbn10: '',
      pagecount: 648,
      productcode: 'RGS01186',
      description: '',
      thumbnail: expect.stringContaining('pic9628164'),
      image: expect.stringContaining('pic9628164'),
    });
    expect(book.versions?.[1]).toMatchObject({ format: 'electronic', isbn13: '', pagecount: 650 });
  });

  it("reads a magazine issue's publication date, since BGG gives it no year", () => {
    const [issue] = parseThings(fixture('issue-361225'));

    expect(issue.type).toBe('rpgissue');
    expect(issue.datepublished).toBe('2021-04-30');
    expect(issue.yearpublished).toBeUndefined();
  });

  describe("a line's item list", () => {
    const dccLine = readFileSync(join(__dirname, '../../testing/fixtures/family__id=118267__type=rpg.xml'), 'utf8');

    // By title, with magazine issues after the books, so sorting by id would mix them.
    it('lists the things the line names, each once, in BGG’s order', () => {
      const ids = parseRpgLineItemIds(dccLine);

      expect(ids).toHaveLength(13);
      expect(ids?.slice(0, 3)).toEqual(['thing:472443', 'thing:472442', 'thing:482291']);
      expect(ids?.at(-1)).toBe('thing:486334');
    });

    it('keeps the order of a large line’s cut, issues after the books', () => {
      const ids = parseRpgLineItemIds(fixture('rpg-line-17181-cut'));

      expect(ids).toHaveLength(60);
      expect(ids?.[0]).toBe('thing:258732');
      expect(ids?.[30]).toBe('thing:387');
      expect(ids?.[40]).toBe('thing:221993');
      expect(ids?.at(-1)).toBe('thing:280859');
    });

    it('is undefined when BGG has no such line', () => {
      expect(parseRpgLineItemIds('<items termsofuse="x"></items>')).toBeUndefined();
      expect(parseRpgLineItemIds('<items><item type="boardgamefamily" id="1"/></items>')).toBeUndefined();
    });

    it('leaves out links that name no line item', () => {
      const xml =
        '<items><item type="rpg" id="1">' +
        '<link type="rpg" id="5" inbound="true"/><link type="rpg" id="5" inbound="true"/>' +
        '<link type="rpg" id="6"/><link type="rpg" id="0" inbound="true"/>' +
        '<link type="rpgmechanic" id="7" inbound="true"/>' +
        '</item></items>';

      expect(parseRpgLineItemIds(xml)).toEqual(['thing:5']);
    });
  });
});
