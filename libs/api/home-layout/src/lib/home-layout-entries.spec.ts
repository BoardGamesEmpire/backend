import { CodedHttpException } from '@bge/i18n';
import { layoutEntriesEqual, parseHomeLayoutEntries } from './home-layout-entries';

/** A user's own layout as checked for `PUT /users/me/home-layout`. */
const parse = (raw: unknown) => parseHomeLayoutEntries(raw, 'own');

/** The refusal `parseHomeLayoutEntries` throws for `raw`, as its status and response body. */
function refusalOf(raw: unknown): { body: Record<string, unknown>; status: number } {
  try {
    parse(raw);
  } catch (error) {
    if (error instanceof CodedHttpException) {
      return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
    }

    throw error;
  }

  throw new Error('expected a refusal');
}

const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, hidden: false, ...extra });

describe('parseHomeLayoutEntries', () => {
  it('accepts core and plugin home sections and returns them normalized (#1830)', () => {
    expect(
      parse([
        { id: 'core.upcoming_events', hidden: false },
        { id: 'plugin.acme.bgg-news.top-ten', hidden: true, settings: { n: 5 } },
        { id: 'core.stats', hidden: false },
      ]),
    ).toStrictEqual([
      { id: 'core.upcoming_events', hidden: false },
      { id: 'plugin.acme.bgg-news.top-ten', hidden: true, settings: { n: 5 } },
      { id: 'core.stats', hidden: false },
    ]);
  });

  it('drops keys an entry has beyond id, hidden and settings (#1830)', () => {
    expect(parse([{ id: 'core.stats', hidden: false, size: 'wide' }])).toStrictEqual([
      { id: 'core.stats', hidden: false },
    ]);
  });

  it('refuses an empty list: following the default is a removal (#1830)', () => {
    expect(refusalOf([])).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_EMPTY', message: expect.objectContaining({ key: 'errors.home_layout.empty' }) },
    });
  });

  // Removing the default goes back to the app's built-in order, not to the
  // default, so the default's empty refusal gives its own advice (#1830).
  it('refuses an empty default with advice about the default (#1830)', () => {
    expect(() => parseHomeLayoutEntries([], 'default')).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          code: 'HOME_LAYOUT_EMPTY',
          message: expect.objectContaining({ key: 'errors.home_layout.default_empty' }),
        }),
      }),
    );
  });

  it('refuses more than 100 entries, naming the max (#1830)', () => {
    const entries = Array.from({ length: 101 }, (_, i) => entry(`core.section_${i}`));

    expect(refusalOf(entries)).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_TOO_MANY_ENTRIES', max: 100 },
    });
    expect(parse(entries.slice(0, 100))).toHaveLength(100);
  });

  it.each([
    ['not a list', 'x', undefined],
    ['an entry that is not an object', [5], 0],
    ['an entry that is a list', [[]], 0],
    ['an id that is not text', [{ id: 5, hidden: false }], 0],
    ['hidden given as the text "false"', [{ id: 'core.stats', hidden: 'false' }], 0],
    ['hidden given as 0', [{ id: 'core.stats', hidden: 0 }], 0],
    ['hidden left out', [{ id: 'core.stats' }], 0],
    ['settings that are a list', [entry('core.stats', { settings: [] })], 0],
    ['settings that are null', [entry('core.stats', { settings: null })], 0],
    ['settings that are text', [entry('core.a'), entry('core.stats', { settings: 'x' })], 1],
    // A body's 1e400 parses to Infinity, which JSON can't store as sent (#1830).
    ['settings holding a number too large for JSON', [entry('core.stats', { settings: JSON.parse('{"n":1e400}') })], 0],
    ['settings holding NaN deep inside', [entry('core.stats', { settings: { a: [{ n: Number.NaN }] } })], 0],
    // Postgres jsonb rejects NUL and unpaired UTF-16 surrogates in values and keys (#1830).
    ['settings holding a NUL in a string value', [entry('core.stats', { settings: { label: 'a\u0000b' } })], 0],
    ['settings holding a NUL in an object key', [entry('core.stats', { settings: { 'a\u0000b': 1 } })], 0],
    ['settings holding a NUL in a nested list', [entry('core.stats', { settings: { a: [{ t: '\u0000' }] } })], 0],
    ['settings holding a lone high surrogate', [entry('core.stats', { settings: { label: 'a\uD800b' } })], 0],
    ['settings holding a lone low surrogate in a key', [entry('core.stats', { settings: { '\uDC00': 1 } })], 0],
  ])('refuses %s as an invalid entry (#1830)', (_, raw, index) => {
    const refusal = refusalOf(raw);

    expect(refusal).toMatchObject({ status: 400, body: { code: 'HOME_LAYOUT_INVALID_ENTRY' } });
    expect(refusal.body['index']).toBe(index);
  });

  it.each([
    ['an upper-case name', 'core.Stats'],
    ['an unknown family', 'shelf.x'],
    ['a plugin slug with no author part', 'plugin.bgg-news.top-ten'],
    ["a plugin's own name shorter than three characters", 'plugin.acme.ab.key'],
    ['a plugin id with no key', 'plugin.acme.bgg-news'],
    ['a core id with no name', 'core.'],
    ['a key with a dot in it', 'plugin.acme.bgg-news.top.ten'],
    ['a name that starts with a digit', 'core.1stats'],
  ])('refuses %s as an invalid id (#1830)', (_, id) => {
    expect(refusalOf([entry(id)])).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_INVALID_ID', index: 0, id },
    });
  });

  // A core name or a key must start with a letter; an author name needn't (#1102).
  it.each(['plugin.4lice.bgg-news.top-ten', 'plugin.my-org.bgg-news.top-ten'])(
    "accepts '%s', whose author name is a GitHub handle (#1102)",
    (id) => {
      expect(parse([entry(id)])).toStrictEqual([{ id, hidden: false }]);
    },
  );

  it('refuses an id longer than 168 characters, naming the max (#1830)', () => {
    const id = `core.${'a'.repeat(164)}`;

    expect(id).toHaveLength(169);
    expect(refusalOf([entry(id)])).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_ID_TOO_LONG', index: 0, max: 168 },
    });
    expect(parse([entry(id.slice(0, 168))])).toHaveLength(1);
  });

  it('leaves the longest plugin slug room for a key of 56 characters (#1102)', () => {
    const slug = `${'a'.repeat(39)}.${'b'.repeat(64)}`;
    const id = `plugin.${slug}.${'k'.repeat(56)}`;

    expect(id).toHaveLength(168);
    expect(parse([entry(id)])).toStrictEqual([{ id, hidden: false }]);
  });

  it('refuses an id listed twice, naming the second (#1830)', () => {
    expect(refusalOf([entry('core.stats'), entry('core.stats', { hidden: true })])).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_DUPLICATE_ID', index: 1, id: 'core.stats' },
    });
  });

  it('measures settings in UTF-8 bytes, refusing more than 1024 (#1830)', () => {
    // `{"t":"…"}` is 8 bytes around the text; each é is two bytes and one character.
    const fits = { t: 'é'.repeat(508) };
    const over = { t: `${'é'.repeat(508)}a` };

    expect(parse([entry('core.stats', { settings: fits })])).toHaveLength(1);
    expect(refusalOf([entry('core.stats', { settings: over })])).toMatchObject({
      status: 400,
      body: { code: 'HOME_LAYOUT_SETTINGS_TOO_LARGE', index: 0, max: 1024 },
    });
  });

  // The database stores -0 as 0, so a retried save of -0 must compare equal
  // to what it saved rather than conflict with itself (#1830).
  it('keeps settings as they are stored, -0 as 0 (#1830)', () => {
    const sent = [entry('core.stats', { settings: JSON.parse('{"n":-0,"list":[-0]}') })];
    const [parsed] = parse(sent);

    expect(Object.is(parsed.settings?.['n'], 0)).toBe(true);
    expect(layoutEntriesEqual(parse(sent), [{ hidden: false, id: 'core.stats', settings: { list: [0], n: 0 } }])).toBe(
      true,
    );
  });

  it('keeps valid astral Unicode surrogate pairs in settings (#1830)', () => {
    const entries = [entry('core.stats', { settings: { '🎲': '🎉' } })];

    expect(parse(entries)).toStrictEqual(entries);
  });
});

describe('layoutEntriesEqual', () => {
  it('ignores the order of keys in settings, integer-like keys included (#1830)', () => {
    expect(
      layoutEntriesEqual(
        [{ id: 'core.stats', hidden: false, settings: { b: 1, a: 2, '10': 0, '2': 0 } }],
        [{ id: 'core.stats', hidden: false, settings: { '2': 0, a: 2, '10': 0, b: 1 } }],
      ),
    ).toBe(true);
  });

  it.each([
    ['hidden differs', [{ id: 'core.a', hidden: false }], [{ id: 'core.a', hidden: true }]],
    [
      'the order differs',
      [
        { id: 'core.a', hidden: false },
        { id: 'core.b', hidden: false },
      ],
      [
        { id: 'core.b', hidden: false },
        { id: 'core.a', hidden: false },
      ],
    ],
    ['only one has settings', [{ id: 'core.a', hidden: false, settings: {} }], [{ id: 'core.a', hidden: false }]],
    [
      'a settings value differs',
      [{ id: 'core.a', hidden: false, settings: { n: 1 } }],
      [{ id: 'core.a', hidden: false, settings: { n: 2 } }],
    ],
  ])('is false when %s (#1830)', (_, a, b) => {
    expect(layoutEntriesEqual(a, b)).toBe(false);
  });
});
