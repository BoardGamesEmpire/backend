import * as proto from '@boardgamesempire/proto-gateway';
import { GameType, IGDB_STEAM_EXTERNAL_GAME_SOURCE, PlatformType, Region } from '../constants';
import type { IgdbGame } from '../types';
import { IGDB_FAMILY_PREFIX, toGameData, toGameSearchData, toSearchNarrowing, utcYearStart } from './game.mapper';

// The proto GameReleaseData.release_date field is contractually an ISO 8601 date
// string ("2007-09-25"). These tests assert its shape. The exact date, read in
// UTC, is held under "publish year" below (#719).
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

describe('game.mapper', () => {
  describe('seasons and bundles (#1396)', () => {
    const season: IgdbGame = { id: 7, name: 'Season One', game_type: GameType.Season, parent_game: 42 };

    it('maps a season to DLC of the game it names as parent_game, on fetch', () => {
      const data = toGameData(season);

      expect(data.contentType).toBe(proto.ContentType.CONTENT_TYPE_DLC);
      expect(data.baseGameExternalIds).toEqual(['42']);
    });

    it('maps a season to DLC of the game it names as parent_game, on search', () => {
      const data = toGameSearchData(season);

      expect(data.contentType).toBe(proto.ContentType.CONTENT_TYPE_DLC);
      expect(data.baseGameExternalIds).toEqual(['42']);
    });

    it('keeps a bundle a bundle', () => {
      const bundle: IgdbGame = { id: 8, name: 'Big Bundle', game_type: GameType.Bundle };

      expect(toGameData(bundle).contentType).toBe(proto.ContentType.CONTENT_TYPE_BUNDLE);
    });
  });

  describe('bundles a game belongs to (#1394)', () => {
    it('sends the bundles IGDB lists a game in as bundle ids, each once (#1394)', () => {
      const data = toGameData({ id: 1, name: 'Hollow Knight', bundles: [1002, 1001, 1002] });

      expect(data.bundleExternalIds).toEqual(['1002', '1001']);
      expect(data.worksWithExternalIds).toEqual([]);
      expect(data.contentExternalIds).toEqual([]);
    });

    it('sends no bundle ids when IGDB lists none (#1394)', () => {
      expect(toGameData({ id: 1, name: 'Hollow Knight' }).bundleExternalIds).toEqual([]);
      expect(toGameData({ id: 1, name: 'Hollow Knight', bundles: [] }).bundleExternalIds).toEqual([]);
    });
  });

  describe('release dates (proto ISO 8601 contract)', () => {
    it('emits a precise unix date as an ISO 8601 string', () => {
      const game: IgdbGame = {
        id: 1,
        name: 'Released Game',
        release_dates: [
          {
            id: 10,
            platform: { id: 6, name: 'PC', platform_type: PlatformType.Computer },
            date: 1600000000,
            region: Region.NorthAmerica,
          },
        ],
      };

      const [release] = toGameData(game).releases;

      expect(release.releaseDate).toMatch(ISO_DATE);
      // Regression guard for the downstream toReleaseDate(new Date(iso)) contract.
      expect(Number.isNaN(new Date(release.releaseDate as string).getTime())).toBe(false);
      expect(release.localizations[0].releaseDate).toMatch(ISO_DATE);
    });

    it('drops the free-form human date instead of emitting a non-ISO string', () => {
      // IGDB returns only `human` for TBD/quarterly dates. Emitting it verbatim
      // produced an Invalid Date downstream and failed the whole import.
      const game: IgdbGame = {
        id: 2,
        name: 'Upcoming Game',
        release_dates: [
          {
            id: 20,
            platform: { id: 6, name: 'PC', platform_type: PlatformType.Computer },
            human: '2020 Q3',
            region: Region.NorthAmerica,
          },
        ],
      };

      const [release] = toGameData(game).releases;

      expect(release.releaseDate).toBeUndefined();
      expect(release.localizations[0].releaseDate).toBeUndefined();
    });

    it('keeps the precise date even when other entries only have human dates', () => {
      const game: IgdbGame = {
        id: 3,
        name: 'Mixed Game',
        release_dates: [
          {
            id: 30,
            platform: { id: 6, name: 'PC', platform_type: PlatformType.Computer },
            human: 'TBD',
            region: Region.Europe,
          },
          {
            id: 31,
            platform: { id: 6, name: 'PC', platform_type: PlatformType.Computer },
            date: 1600000000,
            region: Region.NorthAmerica,
          },
        ],
      };

      const [release] = toGameData(game).releases;

      // Both entries share a platform, so they collapse into one release whose
      // primary (earliest precise) date wins; the human-only localization is
      // dropped rather than corrupting the payload.
      expect(release.releaseDate).toMatch(ISO_DATE);
      const europe = release.localizations.find((l) => l.region?.regionCode === 'eu');
      expect(europe?.releaseDate).toBeUndefined();
    });
  });

  describe('toSearchNarrowing', () => {
    const filter = (overrides: Partial<proto.SearchFilter>): proto.SearchFilter => ({
      platformTypes: [],
      contentTypes: [],
      gameTypes: [],
      excludedGameTypes: [],
      ...overrides,
    });

    it('narrows nothing for a search without a filter, or with empty lists', () => {
      expect(toSearchNarrowing(undefined)).toEqual({});
      expect(toSearchNarrowing(filter({}))).toEqual({});
    });

    it('asks for every game type a content type maps from', () => {
      expect(toSearchNarrowing(filter({ contentTypes: [proto.ContentType.CONTENT_TYPE_BASE_GAME] }))).toEqual({
        gameTypes: [GameType.MainGame, GameType.Fork],
      });
      expect(toSearchNarrowing(filter({ contentTypes: [proto.ContentType.CONTENT_TYPE_DLC] }))).toEqual({
        gameTypes: [GameType.DLC, GameType.Episode, GameType.Season, GameType.PackAddon],
      });
    });

    it('asks for the platform types each platform type maps from, operating systems and computers for mobile', () => {
      expect(
        toSearchNarrowing(
          filter({
            platformTypes: [proto.PlatformType.PLATFORM_TYPE_PORTABLE, proto.PlatformType.PLATFORM_TYPE_CONSOLE],
          }),
        ),
      ).toEqual({ platformTypes: [PlatformType.Console, PlatformType.PortableConsole] });
      expect(toSearchNarrowing(filter({ platformTypes: [proto.PlatformType.PLATFORM_TYPE_MOBILE] }))).toEqual({
        platformTypes: [PlatformType.OperatingSystem, PlatformType.Computer],
      });
    });

    it('leaves platform types unnarrowed when the filter names other, which stands for types IGDB can’t be asked for', () => {
      expect(
        toSearchNarrowing(
          filter({
            platformTypes: [proto.PlatformType.PLATFORM_TYPE_OTHER, proto.PlatformType.PLATFORM_TYPE_PC],
            contentTypes: [proto.ContentType.CONTENT_TYPE_MOD],
            gameTypes: [],
            excludedGameTypes: [],
          }),
        ),
      ).toEqual({ gameTypes: [GameType.Mod] });
    });

    it('answers null when an axis names nothing IGDB has, so IGDB isn’t asked', () => {
      expect(toSearchNarrowing(filter({ platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP] }))).toBeNull();
      expect(toSearchNarrowing(filter({ contentTypes: [proto.ContentType.CONTENT_TYPE_UNSPECIFIED] }))).toBeNull();
    });

    // IGDB dates a game by its first release, in Unix seconds, and a year is
    // read in UTC, so the narrowing agrees with the year each result is sent
    // with (#719).
    it('narrows to games released from the minimum’s first day up to the day after the maximum’s last', () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 1990, max: 1999 } }))).toEqual({
        releasedBetween: { from: 631152000, before: 946684800, orUnknown: false },
      });
    });

    it('narrows by one bound alone, and keeps undated games when the range includes unknown ones', () => {
      expect(toSearchNarrowing(filter({ publishYear: { max: 1999, includeUnknown: true } }))).toEqual({
        releasedBetween: { before: 946684800, orUnknown: true },
      });
    });

    it('narrows nothing by a range with no bound', () => {
      expect(toSearchNarrowing(filter({ publishYear: { includeUnknown: true } }))).toEqual({});
    });

    // A Date holds about 275,000 years either side of 1970. A maximum past
    // that holds for every date, so it narrows nothing (#719); a minimum past
    // it holds for none (#1082).
    it('leaves out a bound no date can reach', () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 1990, max: 300_000 } }))).toEqual({
        releasedBetween: { from: 631152000, orUnknown: false },
      });
      expect(toSearchNarrowing(filter({ publishYear: { min: 300_000 } }))).toBeNull();
    });

    // IGDB holds a date as a signed 32-bit count of seconds, from late 1901 to
    // early 2038, and refuses a filter on a value outside it with a 400. Every
    // date it holds is inside, so a bound outside narrows nothing (#1082).
    it("leaves out a bound IGDB's dates can't reach, which IGDB would refuse", () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 1900, max: 1999 } }))).toEqual({
        releasedBetween: { before: 946684800, orUnknown: false },
      });
      expect(toSearchNarrowing(filter({ publishYear: { min: 1990, max: 2040 } }))).toEqual({
        releasedBetween: { from: 631152000, orUnknown: false },
      });
      expect(toSearchNarrowing(filter({ publishYear: { min: -10000, max: 10000, includeUnknown: true } }))).toEqual({});
    });

    // A bound left out still left out games with no first release date. IGDB
    // pages before the server drops what the range excludes, so asking for
    // those would let them take a page's places from dated matches (#1082).
    it('asks only for dated games when every bound is left out and the range leaves unknown ones out', () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 1900 } }))).toEqual({ datedOnly: true });
      expect(toSearchNarrowing(filter({ publishYear: { max: 2040 } }))).toEqual({ datedOnly: true });
      expect(toSearchNarrowing(filter({ publishYear: { min: 1900, max: 2040 } }))).toEqual({ datedOnly: true });
      expect(toSearchNarrowing(filter({ publishYear: { max: 300_000 } }))).toEqual({ datedOnly: true });
      expect(toSearchNarrowing(filter({ publishYear: { min: -300_000 } }))).toEqual({ datedOnly: true });
      expect(toSearchNarrowing(filter({ publishYear: { min: 1900, includeUnknown: true } }))).toEqual({});
    });

    // As the server reads a range (#719): one with no bound narrows nothing,
    // whatever it says of unknown years.
    it('narrows nothing by a range with no bound, even one leaving unknown years out', () => {
      expect(toSearchNarrowing(filter({ publishYear: { includeUnknown: false } }))).toEqual({});
    });

    // A minimum after the span, or a maximum before it, holds for no date
    // IGDB has: only a game with no first release date can match, and when
    // the range leaves those out, nothing can, so IGDB isn't asked (#1082).
    it('asks only for undated games by a range IGDB has no date in, and nothing when it leaves them out', () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 2039, includeUnknown: true } }))).toEqual({
        undatedOnly: true,
      });
      expect(toSearchNarrowing(filter({ publishYear: { max: 1900, includeUnknown: true } }))).toEqual({
        undatedOnly: true,
      });
      expect(toSearchNarrowing(filter({ publishYear: { min: 2039 } }))).toBeNull();
      expect(toSearchNarrowing(filter({ publishYear: { max: 1900 } }))).toBeNull();
    });

    it('keeps a bound on the earliest second IGDB can hold', () => {
      expect(toSearchNarrowing(filter({ publishYear: { min: 1902 } }))).toEqual({
        releasedBetween: { from: -2145916800, orUnknown: false },
      });
    });
  });

  describe('publish year (#719)', () => {
    /** Runs `read` with the process in `zone`, as a server outside UTC is. */
    const inZone = <T>(zone: string, read: () => T): T => {
      const previous = process.env['TZ'];
      process.env['TZ'] = zone;
      try {
        return read();
      } finally {
        if (previous === undefined) {
          delete process.env['TZ'];
        } else {
          process.env['TZ'] = previous;
        }
      }
    };

    const firstReleased = (first_release_date: number): IgdbGame => ({ id: 1, name: 'G', first_release_date });

    it('reads a first release date’s year in UTC', () => {
      // 2020-01-01T00:00:00Z is still 2019 in Los Angeles, and 2019-12-31T23:59:59Z is already 2020 in Tokyo.
      expect(inZone('America/Los_Angeles', () => toGameSearchData(firstReleased(1577836800)).yearPublished)).toBe(2020);
      expect(inZone('Asia/Tokyo', () => toGameSearchData(firstReleased(1577836799)).yearPublished)).toBe(2019);
      expect(inZone('America/Los_Angeles', () => toGameData(firstReleased(1577836800)).yearPublished)).toBe(2020);
    });

    it('dates a release in UTC, so its date and its year agree', () => {
      const game: IgdbGame = {
        id: 1,
        name: 'G',
        release_dates: [
          {
            id: 10,
            platform: { id: 6, name: 'PC', platform_type: PlatformType.Computer },
            date: 1577836800,
            region: Region.NorthAmerica,
          },
        ],
      };

      const [release] = inZone('America/Los_Angeles', () => toGameData(game).releases);

      expect(release.releaseYear).toBe(2020);
      expect(release.releaseDate).toBe('2020-01-01');
      expect(release.localizations[0].releaseDate).toBe('2020-01-01');
    });

    // Date.UTC reads a year from 0 to 99 as 1900 plus it.
    it('takes years before 100 as written', () => {
      expect(utcYearStart(50)).toBe(-60589296000);
      expect(utcYearStart(2000)).toBe(946684800);
      expect(utcYearStart(-500)).toBe(-77945673600);
    });
  });

  // IGDB names a game's Steam app among its external games. Search and fetch
  // both send it, so "already in the game catalog" can match a game imported
  // from a Steam DataGateway (#926).
  describe('cross-references (#926)', () => {
    const STEAM = proto.Upstream.UPSTREAM_STEAM;

    const withExternalGames = (external_games: IgdbGame['external_games']): IgdbGame => ({
      id: 14593,
      name: 'Hollow Knight',
      external_games,
    });

    // `category` is deprecated, and the `external_game_source` id is IGDB's
    // data, not ours, so a change on IGDB's side shows up here rather than as
    // silently missing cross-references.
    it('knows Steam as IGDB’s external_game_source 1', () => {
      expect(IGDB_STEAM_EXTERNAL_GAME_SOURCE).toBe(1);
    });

    it('sends a Steam app as a Steam cross-reference, on fetch and on search', () => {
      const game = withExternalGames([{ id: 9, uid: '367520', external_game_source: 1 }]);

      expect(toGameData(game).crossReferences).toEqual([{ upstream: STEAM, id: '367520' }]);
      expect(toGameSearchData(game).crossReferences).toEqual([{ upstream: STEAM, id: '367520' }]);
    });

    it('leaves out an external game from any other external_game_source, or none', () => {
      const game = withExternalGames([
        { id: 9, uid: '367520', external_game_source: 5 },
        { id: 10, uid: '367521' },
      ]);

      expect(toGameData(game).crossReferences).toEqual([]);
    });

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['missing', undefined],
    ])('leaves out a Steam app whose uid is %s', (_label, uid) => {
      const game = withExternalGames([{ id: 9, uid, external_game_source: 1 }]);

      expect(toGameData(game).crossReferences).toEqual([]);
    });

    it('trims a Steam uid and keeps it otherwise exactly as given', () => {
      const game = withExternalGames([{ id: 9, uid: ' 0367520 ', external_game_source: 1 }]);

      expect(toGameData(game).crossReferences).toEqual([{ upstream: STEAM, id: '0367520' }]);
    });

    it('sends a Steam app named twice once, and two Steam apps in IGDB’s order', () => {
      const game = withExternalGames([
        { id: 9, uid: '367520', external_game_source: 1 },
        { id: 10, uid: '367520', external_game_source: 1 },
        { id: 11, uid: '1030300', external_game_source: 1 },
      ]);

      expect(toGameData(game).crossReferences).toEqual([
        { upstream: STEAM, id: '367520' },
        { upstream: STEAM, id: '1030300' },
      ]);
    });

    it('sends none for a game with no external games', () => {
      expect(toGameData(withExternalGames(undefined)).crossReferences).toEqual([]);
      expect(toGameSearchData(withExternalGames(undefined)).crossReferences).toEqual([]);
    });
  });

  // IGDB numbers its franchises and its collections separately, so franchise 7
  // and collection 7 are two families that share a number (#1395).
  describe('families (#1395)', () => {
    it('sends a franchise as a universe and a collection as a series, each id prefixed by its resource', () => {
      const data = toGameData({
        id: 1,
        name: 'Catan',
        franchises: [{ id: 7, name: 'Catan' }],
        collections: [{ id: 7, name: 'Catan' }],
      });

      expect(data.families).toEqual([
        { externalId: 'franchise:7', name: 'Catan', kind: proto.FamilyKind.FAMILY_KIND_UNIVERSE },
        { externalId: 'collection:7', name: 'Catan', kind: proto.FamilyKind.FAMILY_KIND_SERIES },
      ]);
    });

    it('names the prefixes the family-games lookup reads back', () => {
      expect(IGDB_FAMILY_PREFIX).toEqual({ collection: 'collection:', franchise: 'franchise:' });
    });

    // IGDB keeps a game's main franchise in `franchise` and its other
    // franchises in `franchises`, so a game in one franchise has only the first.
    it('sends the main franchise as a universe, with the other franchises', () => {
      const data = toGameData({
        id: 3,
        name: 'Catan Universe',
        franchise: { id: 7, name: 'Catan' },
        franchises: [{ id: 9, name: 'Klaus Teuber' }],
      });

      expect(data.families).toEqual([
        { externalId: 'franchise:7', name: 'Catan', kind: proto.FamilyKind.FAMILY_KIND_UNIVERSE },
        { externalId: 'franchise:9', name: 'Klaus Teuber', kind: proto.FamilyKind.FAMILY_KIND_UNIVERSE },
      ]);
    });

    it('sends a main franchise listed among the others once', () => {
      const data = toGameData({
        id: 4,
        name: 'Catan',
        franchise: { id: 7, name: 'Catan' },
        franchises: [{ id: 7, name: 'Catan' }],
      });

      expect(data.families.map((family) => family.externalId)).toEqual(['franchise:7']);
    });

    it('sends no family for a game with neither', () => {
      expect(toGameData({ id: 2, name: 'Hollow Knight' }).families).toEqual([]);
    });
  });
});
