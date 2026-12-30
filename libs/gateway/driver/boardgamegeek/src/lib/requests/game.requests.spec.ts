import { createFakeFetch } from '@boardgamesempire/gateway-driver-contract-testing';
import type { Observable } from 'rxjs';
import { firstValueFrom } from 'rxjs';
import { createBggClient } from '../client/bgg-client';
import type {
  BggClientLike,
  BggFamilyQueryParams,
  BggRpgLineQueryParams,
  BggSearchQueryParams,
  BggThingQueryParams,
} from '../client/bgg-client.interface';
import { BGG_RPG_LINE_TYPE, BggThingType, DEFAULT_BGG_SEARCH_TYPES } from '../constants';
import type { BggFamily, BggRpgLine, BggSearchItem, BggSearchResult, BggThing, BggThingId } from '../types';
import {
  chunk,
  collapseSearchItems,
  fetchFamilyRequest,
  fetchRpgLineItemIdsRequest,
  fetchRpgLinesRequest,
  fetchThingRequest,
  fetchThingsRequest,
  searchGamesRequest,
} from './game.requests';

/** The id of the thing BGG numbers `id` (#1567). */
const thingId = (id: number): BggThingId => `thing:${id}`;

/** Item 2 is an expansion, which BGG answers twice: once under each label (#777). */
const BOTH_LABELS = [
  {
    total: 3,
    items: [
      { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan' },
      { id: 'thing:2', type: BggThingType.BoardGame, name: 'Catan: Seafarers' },
      { id: 'thing:2', type: BggThingType.BoardGameExpansion, name: 'Catan: Seafarers' },
    ],
  },
] satisfies BggSearchResult[];

describe('searchGamesRequest', () => {
  it('forwards the query text to client.search.query', async () => {
    const { client, search } = buildMockClient();

    await firstValueFrom(searchGamesRequest('Catan')(client));

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'Catan' }), expect.any(AbortSignal));
  });

  // The client encodes every value it puts in the URL, so encoding here too
  // would send BGG "%26" for "&" (#969, #1082).
  it('hands the client the query as typed', async () => {
    const { client, search } = buildMockClient();

    for (const query of ['Dungeons & Dragons', '1+1', '#']) {
      await firstValueFrom(searchGamesRequest(query)(client));
    }

    expect(search.mock.calls.map(([params]) => params.query)).toEqual(['Dungeons & Dragons', '1+1', '#']);
  });

  it('always asks BGG for base games and expansions, since a base-game search alone returns expansions labelled as base games (#777)', async () => {
    const { client, search } = buildMockClient();

    await firstValueFrom(searchGamesRequest('Catan', 20, 0, [BggThingType.BoardGame])(client));

    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ type: [...DEFAULT_BGG_SEARCH_TYPES] }),
      expect.any(AbortSignal),
    );
  });

  it('drops expansions from a search kept to base games (#777)', async () => {
    const { client } = buildMockClient({ searchResults: BOTH_LABELS });

    const result = await firstValueFrom(searchGamesRequest('Catan', 20, 0, [BggThingType.BoardGame])(client));

    expect(result.map((item) => item.id)).toEqual(['thing:1']);
  });

  it('keeps each expansion once in a search kept to expansions (#777)', async () => {
    const { client } = buildMockClient({ searchResults: BOTH_LABELS });

    const result = await firstValueFrom(searchGamesRequest('Catan', 20, 0, [BggThingType.BoardGameExpansion])(client));

    expect(result.map((item) => item.id)).toEqual(['thing:2']);
  });

  it('leaves out an RPG line when it isn’t kept (#1575)', async () => {
    const { client } = buildMockClient({
      searchResults: [
        {
          total: 2,
          items: [
            { id: 'family:1', type: 'rpg', name: 'Catan: the RPG' },
            { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan' },
          ],
        },
      ],
    });

    const result = await firstValueFrom(searchGamesRequest('Catan')(client));

    expect(result.map((item) => item.id)).toEqual(['thing:1']);
  });

  describe('keeping RPG lines (#1575)', () => {
    const thing = (id: number, type = BggThingType.BoardGame, yearpublished?: number): BggSearchItem => ({
      id: thingId(id),
      type,
      name: `Thing ${id}`,
      yearpublished,
    });
    const line = (id: number): BggSearchItem => ({ id: `family:${id}`, type: 'rpg', name: `Line ${id}` });

    /** The ids a page holds, over `items` as BGG lists them: things first, then lines. */
    const page = async (
      items: BggSearchItem[],
      {
        limit = 20,
        offset = 0,
        keep = [...DEFAULT_BGG_SEARCH_TYPES, BGG_RPG_LINE_TYPE],
        publishYear,
      }: {
        keep?: Parameters<typeof searchGamesRequest>[3];
        limit?: number;
        offset?: number;
        publishYear?: Parameters<typeof searchGamesRequest>[4];
      } = {},
    ) => {
      const { client, search } = buildMockClient({ searchResults: [{ total: items.length, items }] });
      const found = await firstValueFrom(searchGamesRequest('x', limit, offset, keep, publishYear)(client));

      return { ids: found.map(({ id }) => id), asked: search.mock.calls[0][0].type };
    };

    it('asks BGG for lines beside both thing types, and for lines alone when only they are kept', async () => {
      await expect(page([])).resolves.toMatchObject({ asked: ['boardgame', 'boardgameexpansion', 'rpg'] });
      await expect(page([], { keep: [BggThingType.BoardGame, BGG_RPG_LINE_TYPE] })).resolves.toMatchObject({
        asked: ['boardgame', 'boardgameexpansion', 'rpg'],
      });
      await expect(page([], { keep: [BGG_RPG_LINE_TYPE] })).resolves.toMatchObject({ asked: ['rpg'] });
    });

    // BGG lists every thing before the first line, so without this a line
    // falls pages behind: Pathfinder's first came 160th (checked live 2026-12-29).
    it('alternates things and lines, a thing first, until one runs out, each in BGG’s order', async () => {
      await expect(page([thing(1), thing(2), thing(3), thing(4), line(8), line(9)])).resolves.toMatchObject({
        ids: ['thing:1', 'family:8', 'thing:2', 'family:9', 'thing:3', 'thing:4'],
      });
      await expect(page([thing(1), line(7), line(8), line(9)])).resolves.toMatchObject({
        ids: ['thing:1', 'family:7', 'family:8', 'family:9'],
      });
    });

    it('counts an expansion as a board game in that order, once', async () => {
      await expect(
        page([thing(1), thing(2), thing(2, BggThingType.BoardGameExpansion), line(8), line(9)]),
      ).resolves.toMatchObject({ ids: ['thing:1', 'family:8', 'thing:2', 'family:9'] });
    });

    it('pages the alternated list, so pages join up without a gap or a repeat', async () => {
      const items = [thing(1), thing(2), thing(3), line(8), line(9)];

      await expect(page(items, { limit: 2 })).resolves.toMatchObject({ ids: ['thing:1', 'family:8'] });
      await expect(page(items, { limit: 2, offset: 2 })).resolves.toMatchObject({ ids: ['thing:2', 'family:9'] });
      await expect(page(items, { limit: 2, offset: 4 })).resolves.toMatchObject({ ids: ['thing:3'] });
    });

    it('keeps a thing and a line that share a number', async () => {
      await expect(page([thing(118267), line(118267)])).resolves.toMatchObject({
        ids: ['thing:118267', 'family:118267'],
      });
    });

    it('keeps a line, which has no year, in a publish-year range only when it includes unknown ones', async () => {
      const items = [thing(1, BggThingType.BoardGame, 2020), line(8)];

      await expect(page(items, { publishYear: { min: 2000 } })).resolves.toMatchObject({ ids: ['thing:1'] });
      await expect(page(items, { publishYear: { min: 2000, includeUnknown: true } })).resolves.toMatchObject({
        ids: ['thing:1', 'family:8'],
      });
    });
  });

  it('pages after collapsing, so a page holds distinct games (#777)', async () => {
    const searchResults: BggSearchResult[] = [
      {
        total: 10,
        items: [1, 2, 3, 4, 5].flatMap((id) => [
          { id: thingId(id), type: BggThingType.BoardGame, name: `Game ${id}` },
          { id: thingId(id), type: BggThingType.BoardGameExpansion, name: `Game ${id}` },
        ]),
      },
    ];
    const { client } = buildMockClient({ searchResults });

    const result = await firstValueFrom(searchGamesRequest('x', 3, 1)(client));

    expect(result.map((item) => item.id)).toEqual(['thing:2', 'thing:3', 'thing:4']);
  });

  it('filters to the kept types before paging, so offset and limit count only kept games (#777)', async () => {
    const searchResults: BggSearchResult[] = [
      {
        total: 6,
        items: [1, 2, 3, 4, 5, 6].map((id) => ({
          id: thingId(id),
          type: id % 2 ? BggThingType.BoardGame : BggThingType.BoardGameExpansion,
          name: `Game ${id}`,
        })),
      },
    ];
    const { client } = buildMockClient({ searchResults });

    const result = await firstValueFrom(searchGamesRequest('x', 2, 1, [BggThingType.BoardGame])(client));

    expect(result.map((item) => item.id)).toEqual(['thing:3', 'thing:5']);
  });

  it('truncates the result list to the supplied limit', async () => {
    const items: BggSearchResult[] = Array.from({ length: 50 }, (_, i) => ({
      total: 50,
      items: [{ id: thingId(i + 1), type: BggThingType.BoardGame, name: `Game ${i + 1}` }],
    }));
    const { client } = buildMockClient({ searchResults: items });

    const result = await firstValueFrom(searchGamesRequest('any', 5)(client));

    expect(result).toHaveLength(5);
    expect(result[0].id).toBe('thing:1');
    expect(result[4].id).toBe('thing:5');
  });

  it('returns the full list when fewer items than the limit are available', async () => {
    const items: BggSearchResult[] = [
      {
        total: 2,
        items: [
          { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan' },
          { id: 'thing:2', type: BggThingType.BoardGame, name: 'Catan: Seafarers' },
        ],
      },
    ];
    const { client } = buildMockClient({ searchResults: items });

    const result = await firstValueFrom(searchGamesRequest('Catan', 10)(client));

    expect(result).toHaveLength(2);
  });

  it('reads an answer with no items, which BGG sends when nothing matches, as no results (#967)', async () => {
    const { client } = buildMockClient({ searchResults: [{ total: 0 }] });

    await expect(firstValueFrom(searchGamesRequest('code words')(client))).resolves.toEqual([]);
  });

  it('is lazy — does not invoke client.search.query until subscribed', () => {
    const { client, search } = buildMockClient();

    // Construct the request and the inner Observable but never subscribe.
    searchGamesRequest('Catan')(client);

    expect(search).not.toHaveBeenCalled();
  });

  it('re-invokes client.search.query on each subscription', async () => {
    const { client, search } = buildMockClient();
    const request$ = searchGamesRequest('Catan')(client);

    await firstValueFrom(request$);
    await firstValueFrom(request$);

    expect(search).toHaveBeenCalledTimes(2);
  });
});

// Pins the URL the client builds, not just what it's handed (#969).
describe('searchGamesRequest through createBggClient (#969)', () => {
  it('sends the query in the URL so that BGG reads it as typed', async () => {
    const fetch = createFakeFetch(() => ({ body: '<items total="0" termsofuse=""></items>' }));
    const client = createBggClient({ fetch, apiKey: () => 'test-key' });
    const queries = ['Dungeons & Dragons', '1+1', '#'];

    for (const query of queries) {
      await expect(firstValueFrom(searchGamesRequest(query)(client))).resolves.toEqual([]);
    }

    expect(fetch.requests.map(({ url }) => url.searchParams.get('query'))).toEqual(queries);
  });
});

// A search or fetch nothing listens to any more stops reaching BGG (#1082).
describe('requests and unsubscribing (#1082)', () => {
  it.each<[string, (client: BggClientLike) => Observable<unknown>]>([
    ['searchGamesRequest', (client: BggClientLike) => searchGamesRequest('Catan')(client)],
    [
      'fetchThingRequest',
      (client: BggClientLike) => fetchThingRequest('thing:13', { types: [BggThingType.BoardGame] })(client),
    ],
    [
      'fetchThingsRequest',
      (client: BggClientLike) => fetchThingsRequest(['thing:13'], { types: [BggThingType.BoardGame] })(client),
    ],
    ['fetchFamilyRequest', (client: BggClientLike) => fetchFamilyRequest('family:60542')(client)],
  ])('%s aborts its call when unsubscribed', (_name, request) => {
    const { client, thing, search, family } = buildMockClient();
    thing.mockReturnValue(new Promise(() => undefined));
    search.mockReturnValue(new Promise(() => undefined));
    family.mockReturnValue(new Promise(() => undefined));

    request(client).subscribe().unsubscribe();

    const [, signal] = [...thing.mock.calls, ...search.mock.calls, ...family.mock.calls][0] as [
      unknown,
      AbortSignal | undefined,
    ];
    expect(signal?.aborted).toBe(true);
  });
});

// BGG pages in memory, so the range applies before the slice: offset and
// limit count only games in range, and a page fills when BGG has more (#719).
describe('searchGamesRequest with a publish-year range (#719)', () => {
  const dated = (id: number, yearpublished?: number): BggSearchItem => ({
    id: thingId(id),
    type: BggThingType.BoardGame,
    name: `Game ${id}`,
    ...(yearpublished === undefined ? {} : { yearpublished }),
  });

  const searched = (items: BggSearchItem[], limit: number, range: Parameters<typeof searchGamesRequest>[4]) =>
    firstValueFrom(
      searchGamesRequest(
        'x',
        limit,
        0,
        DEFAULT_BGG_SEARCH_TYPES,
        range,
      )(buildMockClient({ searchResults: [{ total: items.length, items }] }).client),
    ).then((result) => result.map((item) => item.id));

  it('applies the publish-year range before paging', async () => {
    await expect(searched([dated(1, 1990), dated(2, 2010), dated(3, 2011)], 2, { min: 2000 })).resolves.toEqual([
      'thing:2',
      'thing:3',
    ]);
  });

  it('takes both bounds inclusive, and negative years', async () => {
    const items = [dated(1, -2200), dated(2, -500), dated(3, 1990), dated(4, 1991)];

    await expect(searched(items, 20, { min: -500, max: 1990 })).resolves.toEqual(['thing:2', 'thing:3']);
  });

  it('keeps an undated item only when the range includes unknown ones', async () => {
    const items = [dated(1, 2010), dated(2), dated(3, 0)];

    await expect(searched(items, 20, { min: 2000 })).resolves.toEqual(['thing:1']);
    await expect(searched(items, 20, { min: 2000, includeUnknown: true })).resolves.toEqual([
      'thing:1',
      'thing:2',
      'thing:3',
    ]);
  });

  it('narrows nothing without a range, or with one that has no bound', async () => {
    const items = [dated(1, 1990), dated(2)];

    await expect(searched(items, 20, undefined)).resolves.toEqual(['thing:1', 'thing:2']);
    await expect(searched(items, 20, { includeUnknown: false })).resolves.toEqual(['thing:1', 'thing:2']);
  });
});

describe('fetchFamilyRequest (#1450)', () => {
  it('asks BGG for the family by its id, as a board game family', async () => {
    const { client, family } = buildMockClient();

    await firstValueFrom(fetchFamilyRequest('family:60542')(client));

    expect(family).toHaveBeenCalledWith({ id: 60542, type: 'boardgamefamily' }, expect.any(AbortSignal));
  });

  it('answers the family BGG sent, or undefined when it sent none', async () => {
    const sent: BggFamily = { id: 'family:60542', name: 'Game: Tzolk&#039;in', memberIds: ['thing:126163'] };

    await expect(
      firstValueFrom(fetchFamilyRequest('family:60542')(buildMockClient({ familyResults: [sent] }).client)),
    ).resolves.toEqual(sent);
    await expect(firstValueFrom(fetchFamilyRequest('family:60542')(buildMockClient().client))).resolves.toBeUndefined();
  });

  it('asks nothing until it is subscribed to', () => {
    const { client, family } = buildMockClient();

    fetchFamilyRequest('family:60542')(client);

    expect(family).not.toHaveBeenCalled();
  });
});

describe('collapseSearchItems (#777)', () => {
  it('labels an id an expansion when any copy says so, and keeps it once', () => {
    expect(collapseSearchItems(BOTH_LABELS[0].items)).toEqual([
      { id: 'thing:1', type: BggThingType.BoardGame, name: 'Catan' },
      { id: 'thing:2', type: BggThingType.BoardGameExpansion, name: 'Catan: Seafarers' },
    ]);
  });

  // Family 118267 is the Dungeon Crawler Carl RPG line, and thing 118267 a
  // video game (#1567).
  it('keeps a thing and a family with the same number (#1567)', () => {
    const items: BggSearchItem[] = [
      { id: 'thing:118267', type: BggThingType.BoardGame, name: 'A thing' },
      { id: 'family:118267', type: 'rpg', name: 'Dungeon Crawler Carl Role Playing Game' },
    ];

    expect(collapseSearchItems(items)).toEqual(items);
  });
});

describe('fetchThingRequest', () => {
  it('forwards the id and stats option to client.thing.query', async () => {
    const { client, thing } = buildMockClient({
      thingResults: [{ id: 'thing:174430', type: BggThingType.BoardGame }],
    });

    await firstValueFrom(fetchThingRequest('thing:174430', { stats: 1, types: [BggThingType.BoardGame] })(client));

    expect(thing).toHaveBeenCalledWith(expect.objectContaining({ id: 174430, stats: 1 }), expect.any(AbortSignal));
  });

  it('omits stats when not requested', async () => {
    const { client, thing } = buildMockClient();

    await firstValueFrom(fetchThingRequest('thing:13', { types: [BggThingType.BoardGame] })(client));

    expect(thing).toHaveBeenCalledWith(expect.objectContaining({ stats: undefined }), expect.any(AbortSignal));
  });

  it('passes a single string when only one type is provided', async () => {
    const { client, thing } = buildMockClient();

    await firstValueFrom(fetchThingRequest('thing:13', { types: [BggThingType.BoardGame] })(client));

    expect(thing).toHaveBeenCalledWith(
      expect.objectContaining({ type: BggThingType.BoardGame }),
      expect.any(AbortSignal),
    );
  });

  it('passes an array of types when multiple are provided', async () => {
    const { client, thing } = buildMockClient();

    await firstValueFrom(
      fetchThingRequest('thing:13', { types: [BggThingType.BoardGame, BggThingType.BoardGameExpansion] })(client),
    );

    expect(thing).toHaveBeenCalledWith(
      expect.objectContaining({ type: [BggThingType.BoardGame, BggThingType.BoardGameExpansion] }),
      expect.any(AbortSignal),
    );
  });

  it('returns the first thing in the result array', async () => {
    const target: BggThing = { id: 'thing:174430', type: BggThingType.BoardGame };
    const { client } = buildMockClient({ thingResults: [target] });

    const result = await firstValueFrom(fetchThingRequest('thing:174430', { types: [BggThingType.BoardGame] })(client));

    expect(result).toBe(target);
  });

  it('returns undefined when the result array is empty', async () => {
    const { client } = buildMockClient({ thingResults: [] });

    const result = await firstValueFrom(fetchThingRequest('thing:999999', { types: [BggThingType.BoardGame] })(client));

    expect(result).toBeUndefined();
  });

  it('is lazy — does not invoke client.thing.query until subscribed', () => {
    const { client, thing } = buildMockClient();

    fetchThingRequest('thing:13', { types: [BggThingType.BoardGame] })(client);

    expect(thing).not.toHaveBeenCalled();
  });
});

describe('fetchThingsRequest', () => {
  it('forwards the id list to client.thing.query', async () => {
    const { client, thing } = buildMockClient();

    await firstValueFrom(
      fetchThingsRequest(['thing:1', 'thing:2', 'thing:3'], { types: [BggThingType.BoardGameExpansion] })(client),
    );

    expect(thing).toHaveBeenCalledWith(expect.objectContaining({ id: [1, 2, 3] }), expect.any(AbortSignal));
  });

  it('returns the full result list', async () => {
    const things: BggThing[] = [
      { id: 'thing:1', type: BggThingType.BoardGameExpansion },
      { id: 'thing:2', type: BggThingType.BoardGameExpansion },
    ];
    const { client } = buildMockClient({ thingResults: things });

    const result = await firstValueFrom(
      fetchThingsRequest(['thing:1', 'thing:2'], { types: [BggThingType.BoardGameExpansion] })(client),
    );

    expect(result).toEqual(things);
  });

  it('is lazy — does not invoke client.thing.query until subscribed', () => {
    const { client, thing } = buildMockClient();

    fetchThingsRequest(['thing:1', 'thing:2'], { types: [BggThingType.BoardGameExpansion] })(client);

    expect(thing).not.toHaveBeenCalled();
  });
});

describe('chunk', () => {
  it('splits items into batches of the given size', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('returns a single batch when items fit', () => {
    expect(chunk([1, 2, 3], 5)).toEqual([[1, 2, 3]]);
  });

  it('returns an empty array for empty input', () => {
    expect(chunk([], 5)).toEqual([]);
  });

  it('throws on a non-positive size', () => {
    expect(() => chunk([1, 2], 0)).toThrow();
    expect(() => chunk([1, 2], -1)).toThrow();
  });
});

describe('fetchRpgLinesRequest (#1575)', () => {
  it('asks for every line in one call, by number, and answers what BGG has', async () => {
    const line: BggRpgLine = { id: 'family:7', mechanics: [] };
    const { client, rpgLine } = buildMockClient({ rpgLineResults: [line] });

    await expect(firstValueFrom(fetchRpgLinesRequest(['family:7', 'family:8'])(client))).resolves.toEqual([line]);

    expect(rpgLine).toHaveBeenCalledTimes(1);
    expect(rpgLine).toHaveBeenCalledWith({ id: [7, 8] }, expect.any(AbortSignal));
  });
});

interface MockClientFixture {
  client: BggClientLike;
  family: jest.Mock<Promise<BggFamily[]>, [BggFamilyQueryParams, AbortSignal?]>;
  rpgLine: jest.Mock<Promise<BggRpgLine[]>, [BggRpgLineQueryParams, AbortSignal?]>;
  search: jest.Mock<Promise<BggSearchResult[]>, [BggSearchQueryParams, AbortSignal?]>;
  thing: jest.Mock<Promise<BggThing[]>, [BggThingQueryParams, AbortSignal?]>;
}

function buildMockClient(options?: {
  familyResults?: BggFamily[];
  rpgLineResults?: BggRpgLine[];
  searchResults?: BggSearchResult[];
  thingResults?: BggThing[];
}): MockClientFixture {
  const family = jest.fn<Promise<BggFamily[]>, [BggFamilyQueryParams, AbortSignal?]>();
  const rpgLine = jest.fn<Promise<BggRpgLine[]>, [BggRpgLineQueryParams, AbortSignal?]>();
  const thing = jest.fn<Promise<BggThing[]>, [BggThingQueryParams, AbortSignal?]>();
  const search = jest.fn<Promise<BggSearchResult[]>, [BggSearchQueryParams, AbortSignal?]>();

  thing.mockResolvedValue(options?.thingResults ?? []);
  search.mockResolvedValue(options?.searchResults ?? []);
  family.mockResolvedValue(options?.familyResults ?? []);
  rpgLine.mockResolvedValue(options?.rpgLineResults ?? []);

  return {
    client: {
      thing: { query: thing },
      search: { query: search },
      user: { query: jest.fn() },
      family: { query: family },
      rpgLine: { query: rpgLine },
      rpgLineItems: { query: jest.fn() },
    },
    thing,
    search,
    family,
    rpgLine,
  };
}

describe('fetchRpgLineItemIdsRequest (#1576)', () => {
  it('asks for the line by its number', async () => {
    const query = jest.fn().mockResolvedValue(['thing:1']);
    const client = { rpgLineItems: { query } } as unknown as BggClientLike;

    await expect(firstValueFrom(fetchRpgLineItemIdsRequest('family:118267')(client))).resolves.toEqual(['thing:1']);
    expect(query).toHaveBeenCalledWith({ id: 118267 }, expect.any(AbortSignal));
  });
});
