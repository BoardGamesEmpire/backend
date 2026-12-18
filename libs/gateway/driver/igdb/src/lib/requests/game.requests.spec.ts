import type { IGDBClient } from '../client/igdb-client.interface';
import { GameType, PlatformType } from '../constants';
import type { IgdbGame } from '../types';
import {
  GAME_FETCH_FIELDS,
  GAME_SEARCH_FIELDS,
  countFamilyGamesRequest,
  fetchExpansionsRequest,
  fetchFamilyGamesRequest,
  fetchGameRequest,
  fetchGamesRequest,
  parseIgdbExternalId,
  parseIgdbFamilyExternalId,
  searchGamesRequest,
} from './game.requests';

/** The signal IgdbCaller hands each request, which the request passes on to the client (#1082). */
const signal = new AbortController().signal;

describe('GameRequests', () => {
  describe('searchGamesRequest', () => {
    it('requests the /games endpoint', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.request).toHaveBeenCalledWith('/games', signal);
    });

    it('applies the search query', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.search).toHaveBeenCalledWith('Hades');
    });

    it('escapes double quotes so the apicalypse search string stays valid', async () => {
      const client = buildMockClient();
      // The builder wraps the term as search "<q>"; an unescaped " would close
      // the string early and produce an IGDB 400.
      await searchGamesRequest('Frog "Detective"')(client, signal);
      expect(client.search).toHaveBeenCalledWith('Frog \\"Detective\\"');
    });

    it('escapes backslashes before quotes so the escape cannot be consumed', async () => {
      const client = buildMockClient();
      await searchGamesRequest('a\\"b')(client, signal);
      expect(client.search).toHaveBeenCalledWith('a\\\\\\"b');
    });

    it('uses the default limit of 20', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.limit).toHaveBeenCalledWith(20);
    });

    it('uses the default offset of 0', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.offset).toHaveBeenCalledWith(0);
    });

    it('forwards explicit limit and offset', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 5, 10)(client, signal);
      expect(client.limit).toHaveBeenCalledWith(5);
      expect(client.offset).toHaveBeenCalledWith(10);
    });

    it('excludes alternate versions via version_parent = null filter', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.where).toHaveBeenCalledWith('version_parent = null & game_type != 14');
    });

    it('requests all GAME_SEARCH_FIELDS', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades')(client, signal);
      expect(client.fields).toHaveBeenCalledWith(expect.arrayContaining([...GAME_SEARCH_FIELDS]));
    });

    it('asks for each game’s external games, so a search sends its Steam app (#926)', () => {
      expect(GAME_SEARCH_FIELDS).toEqual(
        expect.arrayContaining(['external_games.uid', 'external_games.external_game_source']),
      );
    });

    it('resolves with the data array from the response', async () => {
      const games: IgdbGame[] = [{ id: 1, name: 'Hades' }];
      const client = buildMockClient(games);
      const result = await searchGamesRequest('Hades')(client, signal);
      expect(result).toEqual(games);
    });

    it('appends a language filter for a mapped locale', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, 'en-US')(client, signal);
      expect(client.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14 & (language_supports.language = (7) | language_supports.language = null)',
      );
    });

    it('keeps the base filter when the locale is unmapped', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, 'fr-CA')(client, signal);
      // An unmapped locale must not drop the mandatory version_parent/game_type filter.
      expect(client.where).toHaveBeenCalledWith('version_parent = null & game_type != 14');
    });

    it('narrows to games first released within the range, in Unix seconds (#719)', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, {
        releasedBetween: { from: 631152000, before: 946684800, orUnknown: false },
      })(client, signal);
      expect(client.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14 & first_release_date >= 631152000 & first_release_date < 946684800',
      );
    });

    it('asks only for games with no first release date when narrowed to them (#1082)', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, { undatedOnly: true })(client, signal);
      expect(client.where).toHaveBeenCalledWith('version_parent = null & game_type != 14 & first_release_date = null');
    });

    it('asks only for games with a first release date when narrowed to them (#1082)', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, { datedOnly: true })(client, signal);
      expect(client.where).toHaveBeenCalledWith('version_parent = null & game_type != 14 & first_release_date != null');
    });

    it('keeps games with no first release date when the range includes unknown ones (#719)', async () => {
      const both = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, {
        releasedBetween: { from: 631152000, before: 946684800, orUnknown: true },
      })(both, signal);
      expect(both.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14' +
          ' & ((first_release_date >= 631152000 & first_release_date < 946684800) | first_release_date = null)',
      );

      const before = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, { releasedBetween: { before: 946684800, orUnknown: true } })(
        before,
        signal,
      );
      expect(before.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14 & (first_release_date < 946684800 | first_release_date = null)',
      );
    });

    it('leaves out the comparison of a bound left out (#719)', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, undefined, {
        releasedBetween: { from: 631152000, orUnknown: false },
      })(client, signal);
      expect(client.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14 & first_release_date >= 631152000',
      );
    });

    it('narrows to the game types and platform types it is given, before the language filter', async () => {
      const client = buildMockClient();
      await searchGamesRequest('Hades', 20, 0, 'en-US', {
        gameTypes: [GameType.MainGame, GameType.Fork],
        platformTypes: [PlatformType.Console, PlatformType.PortableConsole],
      })(client, signal);
      expect(client.where).toHaveBeenCalledWith(
        'version_parent = null & game_type != 14 & game_type = (0,12) & platforms.platform_type = (1,5)' +
          ' & (language_supports.language = (7) | language_supports.language = null)',
      );
    });
  });

  describe('fetchGameRequest', () => {
    it('requests the /games endpoint', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.request).toHaveBeenCalledWith('/games', signal);
    });

    it('filters by the provided externalId', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.where).toHaveBeenCalledWith(expect.stringContaining('1942'));
    });

    it('leaves updates out of a fetch by id (#1396)', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.where).toHaveBeenCalledWith(`id = '1942' & game_type != 14`);
    });

    it('leaves the fields nothing reads out of the fetch fields (#1396)', () => {
      expect(GAME_FETCH_FIELDS).not.toContain('expansions');
      expect(GAME_FETCH_FIELDS).not.toContain('standalone_expansions');
    });

    it('asks for bundles when fetching a game, not when searching (#1394)', () => {
      expect(GAME_FETCH_FIELDS).toContain('bundles');
      expect(GAME_SEARCH_FIELDS).not.toContain('bundles');
    });

    it('sets limit to 1', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.limit).toHaveBeenCalledWith(1);
    });

    it('requests all GAME_FETCH_FIELDS', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.fields).toHaveBeenCalledWith(expect.arrayContaining([...GAME_FETCH_FIELDS]));
    });

    it('asks for each game’s external games, so a fetch sends its Steam app (#926)', () => {
      expect(GAME_FETCH_FIELDS).toEqual(
        expect.arrayContaining(['external_games.uid', 'external_games.external_game_source']),
      );
    });

    it('includes involved_companies fields for publisher/developer mapping', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.fields).toHaveBeenCalledWith(
        expect.arrayContaining([
          'involved_companies.company.id',
          'involved_companies.company.name',
          'involved_companies.developer',
          'involved_companies.publisher',
        ]),
      );
    });

    it('includes genre and theme fields for category mapping', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942')(client, signal);
      expect(client.fields).toHaveBeenCalledWith(
        expect.arrayContaining(['genres.id', 'genres.name', 'themes.id', 'themes.name']),
      );
    });

    it('resolves with the data array from the response', async () => {
      const games: IgdbGame[] = [{ id: 1942, name: 'Hades' }];
      const client = buildMockClient(games);
      const result = await fetchGameRequest('1942')(client, signal);
      expect(result).toEqual(games);
    });

    it('retains the id filter when the locale is unmapped', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942', 'fr-CA')(client, signal);
      // Dropping the id filter here would fetch an arbitrary game, not game 1942.
      expect(client.where).toHaveBeenCalledWith(`id = '1942' & game_type != 14`);
    });

    it('combines the id filter with a mapped locale language filter', async () => {
      const client = buildMockClient();
      await fetchGameRequest('1942', 'en-US')(client, signal);
      expect(client.where).toHaveBeenCalledWith(
        `id = '1942' & game_type != 14 & (language_supports.language = (7) | language_supports.language = null)`,
      );
    });

    it('refuses a malformed external ID when the request is built, before any client call', () => {
      // The external ID comes from a user's request, and IGDB's query language doesn't escape it (#1067).
      expect(() => fetchGameRequest("1' | id > 0")).toThrow(/expected positive integer/);
    });
  });

  describe('fetchExpansionsRequest', () => {
    it('requests the /games endpoint', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.request).toHaveBeenCalledWith('/games', signal);
    });

    it('includes parent_game filter with the baseExternalId', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith(expect.stringContaining(`parent_game = '1942'`));
    });

    it('includes version_parent filter with the baseExternalId', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith(expect.stringContaining(`version_parent = '1942'`));
    });

    it('leaves updates out of the expansions (#1396)', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith(`(parent_game = '1942' | version_parent = '1942') & game_type != 14`);
    });

    it('leaves the fields nothing reads out of the search fields (#1396)', () => {
      expect(GAME_SEARCH_FIELDS).not.toContain('expansions');
      expect(GAME_SEARCH_FIELDS).not.toContain('standalone_expansions');
    });

    it('uses an OR combinator between the two filters', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith(expect.stringContaining('|'));
    });

    it('sorts by id, so the pages neither overlap nor skip a game (#1092)', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.sort).toHaveBeenCalledWith('id', 'asc');
    });

    it('asks for the most IGDB answers in a page, 500, from the offset it is given (#1092)', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 500)(client, signal);
      expect(client.limit).toHaveBeenCalledWith(500);
      expect(client.offset).toHaveBeenCalledWith(500);
    });

    it('starts at offset 0 for the first page (#1092)', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(client.offset).toHaveBeenCalledWith(0);
    });

    it('resolves with the data array from the response', async () => {
      const games: IgdbGame[] = [{ id: 9001, name: 'DLC', game_type: 1, parent_game: 1942 }];
      const client = buildMockClient(games);
      const result = await fetchExpansionsRequest('1942', 0)(client, signal);
      expect(result).toEqual(games);
    });

    it('retains the parent_game/version_parent filter when the locale is unmapped', async () => {
      const client = buildMockClient();
      await fetchExpansionsRequest('1942', 0, 'en-AU')(client, signal);
      // Dropping this filter would return unrelated games.
      expect(client.where).toHaveBeenCalledWith(`(parent_game = '1942' | version_parent = '1942') & game_type != 14`);
    });

    it('refuses a malformed external ID when the request is built, before any client call', () => {
      // As fetchGameRequest does: the base game's external ID comes from a user's request too (#1067).
      expect(() => fetchExpansionsRequest("1' | id > 0", 0)).toThrow(/expected positive integer/);
    });
  });

  describe('parseIgdbFamilyExternalId (#1450)', () => {
    it.each([
      ['franchise:7', { resource: 'franchise', id: 7 }],
      ['collection:7', { resource: 'collection', id: 7 }],
      ['franchise:1942', { resource: 'franchise', id: 1942 }],
    ])('reads %p', (externalId, expected) => {
      expect(parseIgdbFamilyExternalId(externalId)).toEqual(expected);
    });

    // The id comes from a user's request, and IGDB's query language doesn't
    // escape what is put into a where clause (#1450).
    it.each([
      '7',
      'series:7',
      'franchise:abc',
      'franchise:0',
      'franchise:7 ',
      ' franchise:7',
      'franchise:',
      'franchise:-1',
      'franchise:07',
      'collection:1e3',
      'Franchise:7',
      "franchise:7' | id > 0",
      'franchise:7 | id > 0',
      'franchise:franchise:7',
      '',
    ])('refuses %p', (externalId) => {
      expect(() => parseIgdbFamilyExternalId(externalId)).toThrow(/Invalid IGDB family externalId/);
    });
  });

  describe('fetchFamilyGamesRequest (#1450)', () => {
    it('requests the /games endpoint', async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0)(client, signal);
      expect(client.request).toHaveBeenCalledWith('/games', signal);
    });

    it("asks for a franchise's games by its main franchise and its others, leaving out updates", async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith('(franchise = 7 | franchises = (7)) & game_type != 14');
    });

    it("asks for a collection's games, leaving out updates", async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('collection:7', 20, 0)(client, signal);
      expect(client.where).toHaveBeenCalledWith('collections = (7) & game_type != 14');
    });

    it('sorts by id, so the pages neither overlap nor skip a game', async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0)(client, signal);
      expect(client.sort).toHaveBeenCalledWith('id', 'asc');
    });

    it('forwards the limit and the offset', async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('collection:7', 2, 40)(client, signal);
      expect(client.limit).toHaveBeenCalledWith(2);
      expect(client.offset).toHaveBeenCalledWith(40);
    });

    it('asks for the fields a search result is made of', async () => {
      const client = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0)(client, signal);
      expect(client.fields).toHaveBeenCalledWith(GAME_SEARCH_FIELDS);
    });

    it('keeps the family clause when the locale is unmapped, and adds a language clause when it maps', async () => {
      const unmapped = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0, 'en-AU')(unmapped, signal);
      expect(unmapped.where).toHaveBeenCalledWith('(franchise = 7 | franchises = (7)) & game_type != 14');

      const mapped = buildMockClient();
      await fetchFamilyGamesRequest('franchise:7', 20, 0, 'en')(mapped, signal);
      expect(mapped.where).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\(franchise = 7 \| franchises = \(7\)\) & game_type != 14 & \(language_supports\.language = \(/,
        ),
      );
    });

    it('resolves with the data array from the response', async () => {
      const games: IgdbGame[] = [{ id: 9001, name: 'Game', game_type: 0 }];
      await expect(fetchFamilyGamesRequest('franchise:7', 20, 0)(buildMockClient(games), signal)).resolves.toEqual(
        games,
      );
    });

    it('refuses a malformed family ID when the request is built, before any client call', () => {
      expect(() => fetchFamilyGamesRequest('franchise:abc', 20, 0)).toThrow(/Invalid IGDB family externalId/);
    });
  });

  describe('countFamilyGamesRequest (#1450)', () => {
    it("counts the games with the same where clause as the family's page, and asks for nothing else", async () => {
      const franchise = buildMockClient([], 42);
      const collection = buildMockClient([], 5);

      await expect(countFamilyGamesRequest('franchise:7')(franchise, signal)).resolves.toBe(42);
      await expect(countFamilyGamesRequest('collection:7')(collection, signal)).resolves.toBe(5);

      expect(franchise.where).toHaveBeenCalledWith('(franchise = 7 | franchises = (7)) & game_type != 14');
      expect(franchise.count).toHaveBeenCalledWith('/games', signal);
      expect(collection.where).toHaveBeenCalledWith('collections = (7) & game_type != 14');
      expect(franchise.request).not.toHaveBeenCalled();
    });

    it('carries the language clause the page carries', async () => {
      const page = buildMockClient();
      const count = buildMockClient();

      await fetchFamilyGamesRequest('franchise:7', 20, 0, 'en')(page, signal);
      await countFamilyGamesRequest('franchise:7', 'en')(count, signal);

      expect(count.where.mock.calls).toEqual(page.where.mock.calls);
    });

    it('refuses a malformed family ID when the request is built, before any client call', () => {
      expect(() => countFamilyGamesRequest('7')).toThrow(/Invalid IGDB family externalId/);
    });
  });

  // One query for the whole group, so a batched fetch costs IGDB one request (#928).
  describe('fetchGamesRequest', () => {
    it('asks for every id in one where clause, leaving updates out as a single fetch does', async () => {
      const client = buildMockClient();
      await fetchGamesRequest(['1', '2'])(client, signal);
      expect(client.request).toHaveBeenCalledTimes(1);
      expect(client.request).toHaveBeenCalledWith('/games', signal);
      expect(client.where).toHaveBeenCalledWith('id = (1,2) & game_type != 14');
    });

    // IGDB answers 10 rows when no limit is given, which would drop games from a bigger group.
    it('limits the answer to the number of ids', async () => {
      const client = buildMockClient();
      await fetchGamesRequest(['5', '6', '7'])(client, signal);
      expect(client.limit).toHaveBeenCalledWith(3);
    });

    it('requests the same fields a single fetch does', async () => {
      const client = buildMockClient();
      await fetchGamesRequest(['1', '2'])(client, signal);
      expect(client.fields).toHaveBeenCalledWith(GAME_FETCH_FIELDS);
    });

    it('combines the id filter with a mapped locale language filter, and keeps it when the locale is unmapped', async () => {
      const mapped = buildMockClient();
      await fetchGamesRequest(['1', '2'], 'en-US')(mapped, signal);
      expect(mapped.where).toHaveBeenCalledWith(
        'id = (1,2) & game_type != 14 & (language_supports.language = (7) | language_supports.language = null)',
      );

      const unmapped = buildMockClient();
      await fetchGamesRequest(['1', '2'], 'fr-CA')(unmapped, signal);
      expect(unmapped.where).toHaveBeenCalledWith('id = (1,2) & game_type != 14');
    });

    it('resolves with the data array from the response', async () => {
      const games: IgdbGame[] = [{ id: 1, name: 'A' }];
      const client = buildMockClient(games);
      await expect(fetchGamesRequest(['1', '2'])(client, signal)).resolves.toEqual(games);
    });

    it('refuses a malformed external ID when the request is built, before any client call', () => {
      // As fetchGameRequest does: the IDs come from a user's request and the query language doesn't escape them (#1067).
      expect(() => fetchGamesRequest(['1', "1' | id > 0"])).toThrow(/expected positive integer/);
    });
  });

  describe('parseIgdbExternalId', () => {
    it('answers the number an IGDB id names', () => {
      expect(parseIgdbExternalId('1942')).toBe(1942);
    });

    it.each(['0', '-1', '1.5', '', "1' | id > 0", 'abc', '99999999999999999999', '0x10', '1e3', ' 16', '016'])(
      'refuses %p, which is not a positive integer IGDB could hold (#1067)',
      (externalId) => {
        expect(() => parseIgdbExternalId(externalId)).toThrow(/expected positive integer/);
      },
    );
  });
});

type MockIGDBClient = {
  [K in keyof IGDBClient]: jest.Mock;
};

function buildMockClient(results: IgdbGame[] = [], count = 0): MockIGDBClient {
  const client = {
    fields: jest.fn(),
    limit: jest.fn(),
    offset: jest.fn(),
    search: jest.fn(),
    where: jest.fn(),
    sort: jest.fn(),
    count: jest.fn<Promise<number>, [string]>().mockResolvedValue(count),
    request: jest.fn<Promise<{ data: IgdbGame[] }>, [string]>().mockResolvedValue({ data: results }),
  } as MockIGDBClient;

  // All chain methods return `this` so the fluent API composes correctly.
  (Object.keys(client) as Array<keyof MockIGDBClient>).forEach((key) => {
    if (key !== 'request' && key !== 'count') {
      client[key].mockReturnValue(client);
    }
  });

  return client;
}
