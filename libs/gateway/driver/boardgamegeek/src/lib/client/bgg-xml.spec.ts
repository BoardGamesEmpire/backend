import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFamilies, parseSearch, parseThings, parseUser } from './bgg-xml';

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
      expect(thing.id).toBe(126163);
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
        { id: 126163, type: 'boardgame', name: 'Tzolk&#039;in: The Mayan Calendar', yearpublished: 2012 },
        { id: 143065, type: 'boardgameexpansion', name: '2048', yearpublished: undefined },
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
      { id: 54, name: 'Tikal (DE)' },
      { id: 55, name: undefined },
    ]);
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

    expect(family.id).toBe(60542);
    expect(family.name).toMatch(/^Game: Tzolk/);
    expect([...family.memberIds].sort((a, b) => a - b)).toEqual([126163, 134380, 142580, 143065, 149801]);
  });

  it('reads the families in an answer, each with its id, its name as sent and its members in BGG’s order', () => {
    expect(
      parseFamilies(
        familyXml(`<name type="primary" sortindex="1" value="Game: Tzolk&#039;in"/>${member(7)}${member(3)}`),
      ),
    ).toEqual([{ id: 60542, name: 'Game: Tzolk&#039;in', memberIds: [7, 3] }]);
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
    expect(family.memberIds).toEqual([1]);
  });

  it('counts a member the links repeat once', () => {
    const [family] = parseFamilies(
      familyXml(`<name type="primary" sortindex="1" value="Game: Catan"/>${member(5)}${member(6)}${member(5)}`),
    );

    expect(family.memberIds).toEqual([5, 6]);
  });

  it('counts only the links that point at a member, those marked inbound', () => {
    const [family] = parseFamilies(
      familyXml(
        '<name type="primary" sortindex="1" value="Game: Catan"/>' +
          '<link type="boardgamefamily" id="8" value="Not a member"/>' +
          member(9),
      ),
    );

    expect(family.memberIds).toEqual([9]);
  });

  // BGG files its topics, Theme and Components among them, as families too, and
  // some hold thousands of games: their members are never collected (#1395).
  it.each(['Theme: Colonial', 'Components: Hexagonal Tiles', 'Admin: Better Description Needed', 'No prefix at all'])(
    'collects no member of %p, which is no series or universe',
    (name) => {
      const [family] = parseFamilies(
        familyXml(`<name type="primary" sortindex="1" value="${name}"/>${member(1)}${member(2)}`),
      );

      expect(family).toEqual({ id: 60542, name, memberIds: [] });
    },
  );

  it('reads the name before it decides, so an encoded prefix is read as the text a person reads', () => {
    const [family] = parseFamilies(
      familyXml(`<name type="primary" sortindex="1" value="Series&#58; Catan"/>${member(1)}`),
    );

    expect(family.memberIds).toEqual([1]);
  });

  it('reads an item with no name as one with no members', () => {
    expect(parseFamilies(familyXml(member(1)))).toEqual([{ id: 60542, name: '', memberIds: [] }]);
  });

  it('leaves out a member whose id is not a positive whole number', () => {
    const [family] = parseFamilies(
      familyXml(
        `<name type="primary" sortindex="1" value="Game: Catan"/>${member(4)}` +
          '<link type="boardgamefamily" id="abc" value="x" inbound="true"/>' +
          '<link type="boardgamefamily" id="-3" value="x" inbound="true"/>',
      ),
    );

    expect(family.memberIds).toEqual([4]);
  });

  it('reads an answer with no item as no families', () => {
    expect(parseFamilies('<?xml version="1.0" encoding="utf-8"?><items termsofuse=""></items>')).toEqual([]);
  });

  it('fails on an answer with no items document, so a proxy page never reads as no family', () => {
    expect(() => parseFamilies('<html><body>Please wait</body></html>')).toThrow('BGG answered without an <items>');
  });
});
