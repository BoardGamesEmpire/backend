import {
  ContentFormat,
  FamilyType,
  Prisma,
  Reach,
  ContentType as StoredContentType,
  GameType as StoredGameType,
} from '@bge/database';
import { ServiceAccountService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, createTestingModuleWithDb, rawQueryText, unwrapTransaction } from '@bge/testing';
import { VocabularyLinkService } from '@bge/vocabulary';
import type { GameData } from '@boardgamesempire/proto-gateway';
import {
  ContentType,
  FamilyKind,
  GameType,
  PlatformType as ProtoPlatformType,
  Upstream,
} from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import { IMPORT_TRANSACTION_OPTIONS } from '../constants/import-transaction.constants';
import { BaseGameLinkService } from './base-game-link.service';
import type { StoredLinkIds } from './game.service';
import { GameUpsertService } from './game.service';
import { PersonUpsertService } from './person.service';
import type { PlatformGameMap } from './platform.service';
import { PlatformUpsertService } from './platform.service';
import { ProductGameLinkService } from './product-game-link.service';

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

describe('GameUpsertService', () => {
  let service: GameUpsertService;
  let db: MockDatabaseService;
  let platformService: jest.Mocked<PlatformUpsertService>;
  let vocabulary: { resolveForImport: jest.Mock };
  let personService: jest.Mocked<PersonUpsertService>;
  let serviceAccount: { resolveOrEnsure: jest.Mock };
  let baseGameLinks: { link: jest.Mock };
  let productGameLinks: { linkGame: jest.Mock };

  const GATEWAY_ID = 'gw-bgg';
  const SERVICE_ACCOUNT_ID = 'service-account';

  beforeEach(async () => {
    platformService = {
      upsertPlatformGames: jest.fn(),
      upsertReleases: jest.fn(),
      resolvePlatform: jest.fn(),
      upsertLanguage: jest.fn(),
      inferCapabilities: jest.fn(),
    } as unknown as jest.Mocked<PlatformUpsertService>;

    vocabulary = { resolveForImport: jest.fn() };

    personService = {
      upsertDesigner: jest.fn(),
      upsertArtist: jest.fn(),
      upsertPublisher: jest.fn(),
    } as unknown as jest.Mocked<PersonUpsertService>;

    serviceAccount = { resolveOrEnsure: jest.fn().mockResolvedValue({ id: SERVICE_ACCOUNT_ID }) };
    baseGameLinks = { link: jest.fn().mockResolvedValue({ baseGameIds: [], isExpansion: false }) };
    productGameLinks = { linkGame: jest.fn().mockResolvedValue(undefined) };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        GameUpsertService,
        { provide: PlatformUpsertService, useValue: platformService },
        { provide: VocabularyLinkService, useValue: vocabulary },
        { provide: PersonUpsertService, useValue: personService },
        { provide: ServiceAccountService, useValue: serviceAccount },
        { provide: BaseGameLinkService, useValue: baseGameLinks },
        { provide: ProductGameLinkService, useValue: productGameLinks },
      ],
    });

    service = module.get(GameUpsertService);
    db = mockDb;
    // The content type the game then has, which the import reads back (#927).
    db.game.update.mockImplementation((({ data }: { data: { contentType?: StoredContentType } }) =>
      Promise.resolve({ contentType: data.contentType ?? StoredContentType.Unknown })) as never);
    // A new game is created, or matched, in a transaction (#927).
    unwrapTransaction(db);
    db.gameSource.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  function bggGameData(overrides: Partial<GameData> = {}): GameData {
    return {
      externalId: '13',
      title: 'Catan',
      contentType: 'CONTENT_TYPE_BASE_GAME',
      minPlayers: 3,
      maxPlayers: 4,
      minPlaytime: 60,
      maxPlaytime: 120,
      platforms: [
        {
          externalId: 'tabletop',
          name: 'Tabletop',
          platformType: ProtoPlatformType.PLATFORM_TYPE_TABLETOP,
        },
      ],
      releases: [],
      mechanics: [],
      categories: [],
      families: [],
      designers: [],
      artists: [],
      publishers: [],
      dlc: [],
      themes: [],
      ageRatings: [],
      metadataKeys: [],
      metadataValues: [],
      ...overrides,
    } as GameData;
  }

  function igdbGameData(overrides: Partial<GameData> = {}): GameData {
    return {
      externalId: '1942',
      title: 'The Witcher 3',
      contentType: 'CONTENT_TYPE_BASE_GAME',
      minPlayers: 1,
      maxPlayers: 1,
      platforms: [
        {
          externalId: '48',
          name: 'PlayStation 5',
          abbreviation: 'PS5',
          platformType: ProtoPlatformType.PLATFORM_TYPE_CONSOLE,
        },
        {
          externalId: '6',
          name: 'PC (Microsoft Windows)',
          abbreviation: 'PC',
          platformType: ProtoPlatformType.PLATFORM_TYPE_PC,
        },
      ],
      releases: [
        {
          externalId: 'rd-ps5',
          platform: {
            externalId: '48',
            name: 'PlayStation 5',
            abbreviation: 'PS5',
            platformType: ProtoPlatformType.PLATFORM_TYPE_CONSOLE,
          },
          status: 'RELEASE_STATUS_RELEASED',
          releaseDate: '2022-12-14',
          localizations: [],
          languages: [],
        },
        {
          externalId: 'rd-pc',
          platform: {
            externalId: '6',
            name: 'PC (Microsoft Windows)',
            abbreviation: 'PC',
            platformType: ProtoPlatformType.PLATFORM_TYPE_PC,
          },
          status: 'RELEASE_STATUS_RELEASED',
          releaseDate: '2015-05-19',
          localizations: [],
          languages: [],
        },
      ],
      mechanics: [],
      categories: [],
      families: [],
      designers: [],
      artists: [],
      publishers: [],
      dlc: [],
      themes: [],
      ageRatings: [],
      metadataKeys: [],
      metadataValues: [],
      ...overrides,
    } as GameData;
  }

  const NO_STORED_IDS: StoredLinkIds = {
    baseExternalIds: [],
    worksWithExternalIds: [],
    contentExternalIds: [],
    bundleExternalIds: [],
  };

  /** What `findGameSource` reads of a DataGateway link that stores nothing. */
  const EMPTY_LINK = { ...NO_STORED_IDS, id: 'link-1', crossReferences: [] };

  /** Its game's oldest DataGateway link, when that is this one (#927). */
  const FIRST_LINK = { gameSources: [{ id: EMPTY_LINK.id }] };

  function stubNewGameCreation(gameId = 'game-1'): void {
    db.gameSource.findUnique.mockResolvedValue(null);
    db.game.create.mockResolvedValue({ id: gameId } as never);
  }

  function stubExistingGame(
    gameId = 'game-1',
    frozen = false,
    stored: Partial<StoredLinkIds> & { crossReferences?: { itemId: string; upstream: string }[] } = {},
  ): void {
    db.gameSource.findUnique.mockResolvedValue({
      ...EMPTY_LINK,
      ...stored,
      game: { ...FIRST_LINK, id: gameId, frozenAt: frozen ? new Date() : null },
    } as never);
  }

  function stubPlatformGameMap(...entries: [string, string][]): void {
    const map: PlatformGameMap = new Map(entries);
    platformService.upsertPlatformGames.mockResolvedValue(map);
    platformService.upsertReleases.mockResolvedValue(undefined);
  }

  describe('upsert', () => {
    it('calls upsertPlatformGames with the game platforms during relation upsert', async () => {
      stubNewGameCreation('game-catan');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      const gameData = bggGameData();
      await service.upsert(gameData, GATEWAY_ID, ContentFormat.PlainText);

      expect(platformService.upsertPlatformGames).toHaveBeenCalledWith(
        'game-catan',
        gameData.platforms,
        gameData,
        GATEWAY_ID,
        { keepExisting: false },
      );
    });

    it('passes the resolved PlatformGameMap to upsertReleases', async () => {
      stubNewGameCreation('game-catan');
      const expectedMap: PlatformGameMap = new Map([['platform-tabletop', 'pg-1']]);
      platformService.upsertPlatformGames.mockResolvedValue(expectedMap);
      platformService.upsertReleases.mockResolvedValue(undefined);

      const gameData = bggGameData();
      await service.upsert(gameData, GATEWAY_ID, ContentFormat.PlainText);

      expect(platformService.upsertReleases).toHaveBeenCalledWith(expectedMap, gameData.releases, GATEWAY_ID, {
        keepExisting: false,
      });
    });

    it('resolves PlatformGames before calling upsertReleases (ordering guarantee)', async () => {
      stubNewGameCreation('game-witcher');

      const callOrder: string[] = [];
      platformService.upsertPlatformGames.mockImplementation(async () => {
        callOrder.push('upsertPlatformGames');
        return new Map([
          ['platform-ps5', 'pg-ps5'],
          ['platform-pc', 'pg-pc'],
        ]);
      });
      platformService.upsertReleases.mockImplementation(async () => {
        callOrder.push('upsertReleases');
      });

      await service.upsert(igdbGameData(), 'gw-igdb', ContentFormat.PlainText);

      expect(callOrder).toEqual(['upsertPlatformGames', 'upsertReleases']);
    });

    it('creates a new Game record with GameSource on first import', async () => {
      stubNewGameCreation('game-new');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      const result = await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(result.gameId).toBe('game-new');
      expect(db.game.create).toHaveBeenCalled();
    });

    it('gives a new game to the service account, Public', async () => {
      // An imported game belongs to the server, not to whoever asked for the
      // import, and that ownership is what keeps it Public: `updateGame` refuses
      // to make a server-owned game private.
      stubNewGameCreation('game-new');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(serviceAccount.resolveOrEnsure).toHaveBeenCalledTimes(1);
      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            reach: Reach.Public,
            createdBy: { connect: { id: SERVICE_ACCOUNT_ID } },
          }),
        }),
      );
    });

    it('leaves ownership and reach alone on re-import', async () => {
      stubExistingGame('game-existing');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(serviceAccount.resolveOrEnsure).not.toHaveBeenCalled();
      const [{ data }] = db.game.update.mock.calls[0];
      expect(data).not.toHaveProperty('createdBy');
      expect(data).not.toHaveProperty('reach');
    });

    it('updates an existing Game record on re-import', async () => {
      stubExistingGame('game-existing');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      const result = await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(result.gameId).toBe('game-existing');
      expect(db.game.update).toHaveBeenCalled();
    });

    it('bulk-links resolved taxonomy/person ids to the game via createMany', async () => {
      stubNewGameCreation('game-linked');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      vocabulary.resolveForImport.mockResolvedValue('mech-1');
      personService.upsertDesigner.mockResolvedValue('designer-1');
      db.gameMechanic.createMany.mockResolvedValue({ count: 1 } as never);
      db.gameDesigner.createMany.mockResolvedValue({ count: 1 } as never);

      await service.upsert(
        bggGameData({
          mechanics: [{ externalId: 'm-1', name: 'Trading' }],
          designers: [{ externalId: 'd-1', name: 'Klaus Teuber' }],
        }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(vocabulary.resolveForImport).toHaveBeenCalledWith('mechanic', GATEWAY_ID, {
        externalId: 'm-1',
        name: 'Trading',
      });
      expect(db.gameMechanic.createMany).toHaveBeenCalledWith({
        data: [{ gameId: 'game-linked', mechanicId: 'mech-1' }],
        skipDuplicates: true,
      });
      expect(db.gameDesigner.createMany).toHaveBeenCalledWith({
        data: [{ gameId: 'game-linked', designerId: 'designer-1' }],
        skipDuplicates: true,
      });
    });

    // The shared resolver answers null for an entry whose link is Pending or
    // Ignored, so the game is imported without it (#718).
    it('links the mechanics, categories and families that resolve, and leaves out those that resolve to null', async () => {
      stubNewGameCreation('game-partial');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      const resolved: Record<string, string | null> = {
        'mechanic:m-1': 'mech-1',
        'mechanic:m-2': null,
        'category:c-1': null,
        'family:f-1': 'fam-1',
      };
      vocabulary.resolveForImport.mockImplementation(
        async (kind: string, _gatewayId: string, entry: { externalId: string }) =>
          resolved[`${kind}:${entry.externalId}`],
      );

      await service.upsert(
        bggGameData({
          mechanics: [
            { externalId: 'm-1', name: 'Trading' },
            { externalId: 'm-2', name: 'Bartering' },
          ],
          categories: [{ externalId: 'c-1', name: 'Economic' }],
          families: [{ externalId: 'f-1', name: 'Catan', kind: FamilyKind.FAMILY_KIND_UNIVERSE }],
        }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameMechanic.createMany).toHaveBeenCalledWith({
        data: [{ gameId: 'game-partial', mechanicId: 'mech-1' }],
        skipDuplicates: true,
      });
      expect(db.gameCategory.createMany).not.toHaveBeenCalled();
      expect(db.gameFamily.createMany).toHaveBeenCalledWith({
        data: [{ gameId: 'game-partial', familyId: 'fam-1' }],
        skipDuplicates: true,
      });
    });

    // A DataGateway sends a family with a kind, a series or a universe. One
    // sent without, or with a kind this server's proto predates (gRPC hands
    // that over as a bare number), has no stored kind, so it is no family (#1395).
    it('resolves a family as its stored kind, and skips one sent without a kind, with a warning (#1395)', async () => {
      stubNewGameCreation('game-kinds');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      vocabulary.resolveForImport.mockResolvedValue('fam-1');
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await service.upsert(
        bggGameData({
          families: [
            { externalId: 'f-1', name: 'Catan', kind: FamilyKind.FAMILY_KIND_UNIVERSE },
            { externalId: 'f-2', name: 'Catan Histories', kind: FamilyKind.FAMILY_KIND_SERIES },
            { externalId: 'f-3', name: 'Theme: Colonial', kind: FamilyKind.FAMILY_KIND_UNSPECIFIED },
            { externalId: 'f-4', name: 'From the future', kind: 99 as never },
          ],
        }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(vocabulary.resolveForImport.mock.calls.filter(([kind]) => kind === 'family')).toEqual([
        ['family', GATEWAY_ID, { externalId: 'f-1', name: 'Catan', kind: FamilyType.Universe }],
        ['family', GATEWAY_ID, { externalId: 'f-2', name: 'Catan Histories', kind: FamilyType.Series }],
      ]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`DataGateway ${GATEWAY_ID}`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'f-3'"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'f-4'"));
      warn.mockRestore();
    });

    // IGDB numbers franchises and collections separately, so one game can carry
    // franchise:7 and collection:7 of one name: two families, two join rows (#1395).
    it('links a game to both a universe and a series of one name, as two game_families rows (#1395)', async () => {
      stubNewGameCreation('game-both');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      const resolved: Record<string, string> = { 'franchise:7': 'fam-universe', 'collection:7': 'fam-series' };
      vocabulary.resolveForImport.mockImplementation(
        async (_kind: string, _gatewayId: string, entry: { externalId: string }) => resolved[entry.externalId],
      );

      await service.upsert(
        bggGameData({
          families: [
            { externalId: 'franchise:7', name: 'Catan', kind: FamilyKind.FAMILY_KIND_UNIVERSE },
            { externalId: 'collection:7', name: 'Catan', kind: FamilyKind.FAMILY_KIND_SERIES },
          ],
        }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameFamily.createMany).toHaveBeenCalledWith({
        data: [
          { gameId: 'game-both', familyId: 'fam-universe' },
          { gameId: 'game-both', familyId: 'fam-series' },
        ],
        skipDuplicates: true,
      });
    });

    it('imports the game with no family when every family it sends lacks a kind (#1395)', async () => {
      stubNewGameCreation('game-no-kinds');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await service.upsert(
        bggGameData({ families: [{ externalId: 'f-3', name: 'Colonial', kind: FamilyKind.FAMILY_KIND_UNSPECIFIED }] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(vocabulary.resolveForImport).not.toHaveBeenCalledWith('family', expect.anything(), expect.anything());
      expect(db.gameFamily.createMany).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('dedupes ids that resolve to the same canonical before the createMany batch', async () => {
      stubNewGameCreation('game-dedup');
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);
      // Two distinct source aliases collapse to one canonical mechanic id.
      vocabulary.resolveForImport.mockResolvedValue('mech-shared');
      db.gameMechanic.createMany.mockResolvedValue({ count: 1 } as never);

      await service.upsert(
        bggGameData({
          mechanics: [
            { externalId: 'm-1', name: 'Trading' },
            { externalId: 'm-2', name: 'Bartering' },
          ],
        }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameMechanic.createMany).toHaveBeenCalledWith({
        data: [{ gameId: 'game-dedup', mechanicId: 'mech-shared' }],
        skipDuplicates: true,
      });
    });

    it('skips Game update when frozen', async () => {
      stubExistingGame('game-frozen', true);
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.update).not.toHaveBeenCalled();
    });

    it('recovers from a concurrent-import unique race by re-fetching the winner and updating it', async () => {
      // Both lookups miss, the one before the transaction and the one inside it
      // (no source yet); a concurrent job then wins the create race, so our
      // create trips the GameSource unique constraint; the recovery re-fetch
      // finds the winner.
      db.gameSource.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...EMPTY_LINK, game: { ...FIRST_LINK, id: 'game-raced', frozenAt: null } } as never);
      db.game.create.mockRejectedValue(uniqueViolation());
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      const result = await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(result).toMatchObject({ gameId: 'game-raced' });
      expect(db.game.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'game-raced' } }));
    });

    it('recovers a frozen raced game without updating it', async () => {
      db.gameSource.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          ...EMPTY_LINK,
          game: { ...FIRST_LINK, id: 'game-raced', frozenAt: new Date() },
        } as never);
      db.game.create.mockRejectedValue(uniqueViolation());
      stubPlatformGameMap(['platform-tabletop', 'pg-1']);

      const result = await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(result).toMatchObject({ gameId: 'game-raced' });
      expect(db.game.update).not.toHaveBeenCalled();
    });

    it('rethrows the unique-constraint error when the raced source is still absent on re-fetch', async () => {
      const err = uniqueViolation();
      db.gameSource.findUnique.mockResolvedValue(null); // every lookup misses
      db.game.create.mockRejectedValue(err);

      await expect(service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText)).rejects.toBe(err);
    });

    it('rethrows non-unique create failures without attempting recovery', async () => {
      const boom = new Error('connection reset');
      db.gameSource.findUnique.mockResolvedValue(null);
      db.game.create.mockRejectedValue(boom);

      await expect(service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText)).rejects.toBe(boom);
      expect(db.gameSource.findUnique).toHaveBeenCalledTimes(2); // before the transaction and in it; no recovery re-fetch
    });
  });

  describe('game type (#1568)', () => {
    const rpg = bggGameData({ gameType: GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME });

    beforeEach(() => platformService.upsertPlatformGames.mockResolvedValue(new Map()));

    function stubStoredType(gameType: StoredGameType | null, frozen = false): void {
      db.gameSource.findUnique.mockResolvedValue({
        ...EMPTY_LINK,
        game: { ...FIRST_LINK, id: 'game-1', gameType, frozenAt: frozen ? new Date() : null },
      } as never);
    }

    it.each([
      ['the type sent', GameType.GAME_TYPE_BOARD_GAME, StoredGameType.BoardGame],
      ['none when unspecified', GameType.GAME_TYPE_UNSPECIFIED, null],
    ])('creates a game with %s', async (_label, gameType, stored) => {
      db.gameSource.findUnique.mockResolvedValue(null);
      db.game.create.mockResolvedValue({ id: 'game-1' } as never);

      await service.upsert(bggGameData({ gameType }), GATEWAY_ID, null);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ gameType: stored }) }),
      );
    });

    // The Dungeon Crawler Carl RPG as the BoardGameGeek driver sends it: no
    // release, so its Tabletop platform game is all that says where it's played.
    it('stores an RPG line as a tabletop RPG on Tabletop, with no release (#1575)', async () => {
      const line = bggGameData({
        externalId: 'family:118267',
        title: 'Dungeon Crawler Carl Role Playing Game',
        gameType: GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
        minPlayers: undefined,
        maxPlayers: undefined,
        minPlaytime: undefined,
        maxPlaytime: undefined,
        releases: [],
      });
      const platformGames: PlatformGameMap = new Map([['platform-tabletop', 'pg-1']]);
      platformService.upsertPlatformGames.mockResolvedValue(platformGames);
      db.gameSource.findUnique.mockResolvedValue(null);
      db.game.create.mockResolvedValue({ id: 'game-1' } as never);

      await service.upsert(line, GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contentType: StoredContentType.BaseGame,
            gameType: StoredGameType.TabletopRolePlayingGame,
          }),
        }),
      );
      expect(platformService.upsertPlatformGames).toHaveBeenCalledWith(
        'game-1',
        [expect.objectContaining({ platformType: ProtoPlatformType.PLATFORM_TYPE_TABLETOP })],
        line,
        GATEWAY_ID,
        { keepExisting: false },
      );
      expect(platformService.upsertReleases).toHaveBeenCalledWith(platformGames, [], GATEWAY_ID, {
        keepExisting: false,
      });
    });

    it('fills a missing type on a re-import', async () => {
      stubStoredType(null);

      await service.upsert(rpg, GATEWAY_ID, null);

      expect(db.game.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ gameType: StoredGameType.TabletopRolePlayingGame }),
        }),
      );
    });

    it.each([
      ['a different type', rpg],
      ['no type', bggGameData()],
    ])('keeps the stored type when a re-import sends %s', async (_label, gameData) => {
      stubStoredType(StoredGameType.BoardGame);

      await service.upsert(gameData, GATEWAY_ID, null);

      expect(db.game.update).toHaveBeenCalled();
      expect(db.game.update.mock.calls[0][0].data).not.toHaveProperty('gameType');
    });

    it('leaves a frozen game without a type as it is', async () => {
      stubStoredType(null, true);

      await service.upsert(rpg, GATEWAY_ID, null);

      expect(db.game.update).not.toHaveBeenCalled();
    });
  });

  describe('descriptions', () => {
    const dlc = (externalId: string, description?: string) => ({
      externalId,
      name: externalId,
      description,
      releases: [],
    });

    beforeEach(() => stubPlatformGameMap(['platform-tabletop', 'pg-1']));

    it("stores a new game's description as Markdown, converted from its DataGateway's content format", async () => {
      stubNewGameCreation('game-new');

      await service.upsert(bggGameData({ description: '<p>Trade <b>wisely</b></p>' }), GATEWAY_ID, ContentFormat.Html);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: 'Trade **wisely**' }) }),
      );
    });

    it('converts the description again on re-import', async () => {
      stubExistingGame('game-existing');

      await service.upsert(bggGameData({ description: '[b]Trade[/b] wisely' }), GATEWAY_ID, ContentFormat.BBCode);

      expect(db.game.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: '**Trade** wisely' }) }),
      );
    });

    it('converts the description of a DataGateway that declared no content format as plain text', async () => {
      stubNewGameCreation('game-new');

      await service.upsert(bggGameData({ description: '#1 <b>pick</b>' }), GATEWAY_ID, null);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: String.raw`\#1 \<b>pick\</b>` }) }),
      );
    });

    it('leaves the stored description alone when the DataGateway sends none', async () => {
      stubExistingGame('game-existing');

      await service.upsert(bggGameData({ description: undefined }), GATEWAY_ID, ContentFormat.Html);

      const [{ data }] = db.game.update.mock.calls[0];
      expect(data.description).toBeUndefined();
    });

    it('stores DLC descriptions as Markdown, new and already linked alike', async () => {
      stubNewGameCreation('game-new');
      db.gameDlcGatewayLink.findUnique
        .mockResolvedValueOnce({ dlcId: 'dlc-linked' } as never)
        .mockResolvedValueOnce(null);
      db.gameDlc.update.mockResolvedValue({} as never);
      db.gameDlc.create.mockResolvedValue({ id: 'dlc-new' } as never);

      await service.upsert(
        bggGameData({ dlc: [dlc('linked', '<i>Old</i> DLC'), dlc('new', 'New <b>DLC</b>')] }),
        GATEWAY_ID,
        ContentFormat.Html,
      );

      expect(db.gameDlc.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: '*Old* DLC' }) }),
      );
      expect(db.gameDlc.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: 'New **DLC**' }) }),
      );
    });

    it('skips a DLC release on a platform whose link is not Resolved (#718)', async () => {
      stubNewGameCreation('game-new');
      db.gameDlc.create.mockResolvedValue({ id: 'dlc-new' } as never);
      platformService.resolvePlatform.mockResolvedValueOnce(null).mockResolvedValueOnce('platform-pc');
      const release = (externalId: string) => ({
        externalId,
        platform: { externalId, name: externalId, platformType: ProtoPlatformType.PLATFORM_TYPE_PC },
        status: 'RELEASE_STATUS_RELEASED',
        localizations: [],
        languages: [],
      });

      await service.upsert(
        bggGameData({ dlc: [{ ...dlc('new'), releases: [release('pending'), release('pc')] }] as GameData['dlc'] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameDlcRelease.upsert).toHaveBeenCalledTimes(1);
      expect(db.gameDlcRelease.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ dlcId: 'dlc-new', platformId: 'platform-pc' }) }),
      );
    });

    it("stores an expansion's description as Markdown", async () => {
      stubNewGameCreation('game-expansion');

      await service.upsert(
        bggGameData({
          externalId: '926',
          description: '[i]More[/i] players',
          contentType: ContentType.CONTENT_TYPE_EXPANSION,
          baseGameExternalIds: ['13'],
        }),
        GATEWAY_ID,
        ContentFormat.BBCode,
      );

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: '*More* players' }) }),
      );
    });
  });

  describe('cross-references (#927)', () => {
    const steam = (...ids: string[]) => ids.map((id) => ({ id, upstream: Upstream.UPSTREAM_STEAM }));
    const stored = (...itemIds: string[]) => itemIds.map((itemId) => ({ itemId, upstream: 'Steam' }));
    const LINK = { gatewayId_externalId: { gatewayId: GATEWAY_ID, externalId: bggGameData().externalId } };

    beforeEach(() => stubPlatformGameMap(['platform-tabletop', 'pg-1']));

    it('stores them on the DataGateway link of a new game', async () => {
      stubNewGameCreation();

      await service.upsert(bggGameData({ crossReferences: steam('620') }), GATEWAY_ID, null);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gameSources: {
              create: expect.objectContaining({ crossReferences: { create: [{ upstream: 'Steam', itemId: '620' }] } }),
            },
          }),
        }),
      );
    });

    it.each([
      ['a game', false],
      ['a frozen game', true],
    ])('replaces those of %s whose re-import sends others, in the write of the id lists', async (_label, frozen) => {
      stubExistingGame('game-1', frozen, { crossReferences: stored('620') });

      await service.upsert(
        bggGameData({ baseGameExternalIds: ['822'], crossReferences: steam('620', '400') }),
        GATEWAY_ID,
        null,
      );

      expect(db.gameSource.update).toHaveBeenCalledTimes(1);
      expect(db.gameSource.update).toHaveBeenCalledWith({
        where: LINK,
        data: {
          ...NO_STORED_IDS,
          baseExternalIds: ['822'],
          crossReferences: { deleteMany: {}, create: stored('620', '400') },
        },
      });
    });

    it('takes them away when a re-import sends none', async () => {
      stubExistingGame('game-1', false, { crossReferences: stored('620') });

      await service.upsert(bggGameData(), GATEWAY_ID, null);

      expect(db.gameSource.update).toHaveBeenCalledWith({
        where: LINK,
        data: { ...NO_STORED_IDS, crossReferences: { deleteMany: {}, create: [] } },
      });
    });

    // The order carries nothing, unlike the base game ids'.
    it('writes nothing when a re-import sends the same ones in another order', async () => {
      stubExistingGame('game-1', false, { crossReferences: stored('620', '400') });

      await service.upsert(bggGameData({ crossReferences: steam('400', '620') }), GATEWAY_ID, null);

      expect(db.gameSource.update).not.toHaveBeenCalled();
    });

    it('leaves them out of a write that only changes an id list', async () => {
      stubExistingGame('game-1', false, { crossReferences: stored('620') });

      await service.upsert(
        bggGameData({ baseGameExternalIds: ['822'], crossReferences: steam('620') }),
        GATEWAY_ID,
        null,
      );

      expect(db.gameSource.update).toHaveBeenCalledWith({
        where: LINK,
        data: { ...NO_STORED_IDS, baseExternalIds: ['822'] },
      });
    });
  });

  describe('a game another DataGateway brought (#927)', () => {
    const LINK = { externalId: '620', gatewayId: 'gw-steam' };
    const steamCopy = (overrides: Partial<GameData> = {}) =>
      bggGameData({
        externalId: '620',
        title: 'Portal 2 on Steam',
        contentType: ContentType.CONTENT_TYPE_BASE_GAME,
        gameType: GameType.GAME_TYPE_VIDEO_GAME,
        description: 'From Steam',
        minPlayers: undefined,
        maxPlayers: undefined,
        minPlaytime: undefined,
        maxPlaytime: undefined,
        ...overrides,
      });

    /** A game with no empty field, whose first link is the IGDB one. */
    const STORED_GAME = {
      id: 'game-portal',
      gameSources: [{ id: 'link-igdb' }],
      contentType: StoredContentType.BaseGame as StoredContentType,
      gameType: StoredGameType.VideoGame as StoredGameType | null,
      frozenAt: null as Date | null,
      title: 'Portal 2',
      description: 'From IGDB' as string | null,
      thumbnail: 'thumbnail',
      image: 'image',
      publishYear: 2011,
      minPlayers: 1,
      maxPlayers: 2,
      minPlayTime: 60,
      maxPlayTime: 120,
      minAge: 10,
      complexity: 2,
      averageRating: 9,
      bayesRating: 8,
      ratingsCount: 100,
    };
    const NO_LISTS = { mechanics: 0, categories: 0, families: 0, designers: 0, artists: 0, publishers: 0, dlc: 0 };
    const LISTS = {
      mechanics: [{ externalId: 'm-1', name: 'Puzzle' }],
      categories: [{ externalId: 'c-1', name: 'Logic' }],
      families: [{ externalId: 'f-1', name: 'Portal', kind: FamilyKind.FAMILY_KIND_SERIES }],
      designers: [{ externalId: 'd-1', name: 'Designer' }],
      artists: [{ externalId: 'a-1', name: 'Artist' }],
      publishers: [{ externalId: 'p-1', name: 'Valve Corporation' }],
      dlc: [{ externalId: 'dlc-1', name: 'DLC', releases: [] }],
    } as unknown as Partial<GameData>;

    let tx: MockDatabaseService;
    let log: jest.SpyInstance;

    const listWrites = () => [
      db.gameMechanic.createMany,
      db.gameCategory.createMany,
      db.gameFamily.createMany,
      db.gameDesigner.createMany,
      db.gameArtist.createMany,
      db.gamePublisher.createMany,
      db.gameDlc.create,
    ];

    /** Every query `client` got, once per call, raw ones included. */
    const queriesOn = (client: MockDatabaseService): string[] => {
      const { $executeRaw, $queryRaw, ...delegates } = client;
      const queries: [string, jest.Mock][] = [
        ['$executeRaw', $executeRaw as unknown as jest.Mock],
        ['$queryRaw', $queryRaw as unknown as jest.Mock],
        ...Object.entries(delegates).flatMap(([model, delegate]) =>
          typeof delegate === 'object' && delegate !== null
            ? Object.entries(delegate as unknown as Record<string, jest.Mock>).map(
                ([query, mock]): [string, jest.Mock] => [`${model}.${query}`, mock],
              )
            : [],
        ),
      ];

      return queries.flatMap(([name, { mock }]) => mock.calls.map(() => name));
    };

    /** The link of the Steam copy, as the database answers it after the import's transaction. */
    function stubLaterLink(game: Partial<typeof STORED_GAME> = {}, lists: Partial<typeof NO_LISTS> = {}) {
      const link = { ...EMPTY_LINK, id: 'link-steam', game: { ...STORED_GAME, ...game } };
      db.game.findUniqueOrThrow.mockResolvedValue({ ...link.game, _count: { ...NO_LISTS, ...lists } } as never);

      return link as never;
    }

    /** No link at the first look, a match in the transaction, and the new link after it. */
    function stubMatch(game: Partial<typeof STORED_GAME> = {}, lists: Partial<typeof NO_LISTS> = {}): void {
      const link = stubLaterLink(game, lists);
      db.gameSource.findUnique.mockResolvedValueOnce(null).mockResolvedValue(link);
      tx.gameSource.findUnique.mockResolvedValue(null);
      tx.gameSource.findMany.mockResolvedValue([
        {
          gameId: 'game-portal',
          game: {
            contentType: game.contentType ?? StoredContentType.BaseGame,
            gameSources: [{ externalId: '71', gatewayId: 'gw-igdb', gateway: { upstream: 'IGDB' } }],
          },
        },
      ] as never);
    }

    /** No transaction links a game, so the one that writes lists is the first. */
    const runsListsOnDb = () => {
      // Clearing mocks keeps a queued implementation.
      db.$transaction.mockReset();
      unwrapTransaction(db);
    };

    beforeEach(() => {
      runsListsOnDb();
      tx = createMockDatabaseService();
      // The first transaction links the game, on a client of its own, so that no
      // query of it can go to `db` unseen. The one that writes lists runs on `db`.
      db.$transaction.mockImplementationOnce((run) => run(tx));
      tx.gameSource.aggregate.mockResolvedValue({
        _max: { announcedAt: new Date(0), createdAt: new Date(0) },
      } as never);
      db.dataGateway.findUnique.mockResolvedValue({ upstream: 'Steam' } as never);
      stubPlatformGameMap(['platform-pc', 'pg-pc']);
      vocabulary.resolveForImport.mockResolvedValue('vocabulary-1');
      personService.upsertDesigner.mockResolvedValue('designer-1');
      personService.upsertArtist.mockResolvedValue('artist-1');
      personService.upsertPublisher.mockResolvedValue('publisher-1');
      db.gameDlc.create.mockResolvedValue({ id: 'dlc-1' } as never);
      log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => log.mockRestore());

    describe('the import that finds it', () => {
      it('links it and creates no game', async () => {
        stubMatch();

        const result = await service.upsert(
          steamCopy({
            baseGameExternalIds: ['400'],
            crossReferences: [{ id: '71', upstream: Upstream.UPSTREAM_IGDB }],
            sourceUrl: 'https://example.com/620',
          }),
          'gw-steam',
          null,
        );

        expect(result.gameId).toBe('game-portal');
        expect(tx.game.create).not.toHaveBeenCalled();
        // Announced already: the game was.
        expect(tx.gameSource.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: {
              ...NO_STORED_IDS,
              ...LINK,
              gameId: 'game-portal',
              announcedAt: expect.any(Date),
              createdAt: expect.any(Date),
              baseExternalIds: ['400'],
              crossReferences: { create: [{ itemId: '71', upstream: 'IGDB' }] },
              sourceUrl: 'https://example.com/620',
            },
          }),
        );
      });

      it('leaves the link unannounced when no link of the game was', async () => {
        stubMatch();
        tx.gameSource.aggregate.mockResolvedValue({ _max: { announcedAt: null, createdAt: new Date(0) } } as never);

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(tx.gameSource.create.mock.calls[0][0].data.announcedAt).toBeNull();
      });

      // Two links can share a millisecond, and workers' clocks can differ.
      it("dates the link after every one of the game's, so it is never the first", async () => {
        stubMatch();
        const ahead = new Date(Date.now() + 60_000);
        tx.gameSource.aggregate.mockResolvedValue({ _max: { announcedAt: null, createdAt: ahead } } as never);

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(tx.gameSource.create.mock.calls[0][0].data.createdAt).toEqual(new Date(ahead.getTime() + 1));
      });

      // Prisma's own limits would fail an import that waits for a lock (#2069).
      it("links it within the limits of an import's transactions", async () => {
        stubMatch();

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), IMPORT_TRANSACTION_OPTIONS);
      });

      it('locks the game it matches, then looks again before it links it', async () => {
        stubMatch();
        const order: string[] = [];
        const rows = await tx.gameSource.findMany();
        tx.gameSource.findMany.mockImplementation((async () => {
          order.push('look');
          return rows;
        }) as never);
        tx.$queryRaw.mockImplementation((async () => {
          order.push('lock');
          return [];
        }) as never);
        tx.gameSource.create.mockImplementation((async () => {
          order.push('link');
          return { id: 'link-steam' };
        }) as never);

        await service.upsert(steamCopy(), 'gw-steam', null);

        const [[query, gameId]] = tx.$queryRaw.mock.calls;
        expect(rawQueryText(query)).toBe('SELECT id FROM games WHERE id = ? FOR NO KEY UPDATE');
        expect(gameId).toBe('game-portal');
        // Each look asks twice: for a cross-reference to it, and for its own id.
        expect(order).toEqual(['look', 'look', 'lock', 'look', 'look', 'link']);
      });

      // Another app of the same store was linked to the game while this import
      // waited for it.
      it('creates a game when the second look refuses the match', async () => {
        stubMatch();
        const linkedTo = (...links: [string, string, string][]) => [
          {
            gameId: 'game-portal',
            game: {
              contentType: StoredContentType.BaseGame,
              gameSources: links.map(([gatewayId, externalId, upstream]) => ({
                externalId,
                gateway: { upstream },
                gatewayId,
              })),
            },
          },
        ];
        let isLocked = false;
        tx.$queryRaw.mockImplementation((async () => {
          isLocked = true;
          return [{ id: 'game-portal' }];
        }) as never);
        tx.gameSource.findMany.mockImplementation((async () =>
          isLocked
            ? linkedTo(['gw-igdb', '71', 'IGDB'], ['gw-steam', '621', 'Steam'])
            : linkedTo(['gw-igdb', '71', 'IGDB'])) as never);
        tx.game.create.mockResolvedValue({ id: 'game-new' } as never);

        const result = await service.upsert(steamCopy(), 'gw-steam', null);

        expect(result.gameId).toBe('game-new');
        expect(tx.gameSource.create).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('other-item-linked'));
      });

      it('creates a game when the one it matched is gone by the second look', async () => {
        stubMatch();
        tx.$queryRaw.mockImplementation((async () => {
          tx.gameSource.findMany.mockResolvedValue([]);
          return [];
        }) as never);
        tx.game.create.mockResolvedValue({ id: 'game-new' } as never);

        const result = await service.upsert(steamCopy(), 'gw-steam', null);

        expect(result.gameId).toBe('game-new');
        expect(tx.gameSource.create).not.toHaveBeenCalled();
      });

      // A re-import moved the cross-reference to another game while this one
      // waited, and another Steam app can be linking that game at this moment.
      it('starts over when the second look finds another game, and links that one under its lock', async () => {
        stubMatch();
        const [found] = await tx.gameSource.findMany();
        tx.$queryRaw.mockImplementation((async () => {
          tx.gameSource.findMany.mockResolvedValue([{ ...found, gameId: 'game-moved-to' }]);
          return [];
        }) as never);
        const attempts: MockDatabaseService[] = [];
        db.$transaction.mockReset().mockImplementation((run) => {
          attempts.push(tx);
          return run(tx);
        });

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(attempts).toHaveLength(2);
        expect(tx.$queryRaw.mock.calls.map(([, gameId]) => gameId)).toEqual(['game-portal', 'game-moved-to']);
        expect(tx.gameSource.create).toHaveBeenCalledTimes(1);
        expect(tx.gameSource.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ gameId: 'game-moved-to' }) }),
        );
      });

      it('leaves a new game unannounced', async () => {
        db.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findMany.mockResolvedValue([]);
        tx.game.create.mockResolvedValue({ id: 'game-new' } as never);

        await service.upsert(steamCopy(), 'gw-steam', null);

        const [[{ data }]] = tx.game.create.mock.calls;
        expect(data.gameSources?.create).toMatchObject(LINK);
        expect(data.gameSources?.create).not.toHaveProperty('announcedAt');
      });

      it('locks its own id and every one it names before it looks', async () => {
        stubMatch();

        await service.upsert(
          steamCopy({ crossReferences: [{ id: '71', upstream: Upstream.UPSTREAM_IGDB }] }),
          'gw-steam',
          null,
        );

        expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
        expect(tx.$executeRaw.mock.calls.map(([query]) => rawQueryText(query))).toEqual([
          'SELECT pg_advisory_xact_lock(?)',
          'SELECT pg_advisory_xact_lock(?)',
        ]);
        const lastLock = Math.max(...tx.$executeRaw.mock.invocationCallOrder);
        expect(lastLock).toBeLessThan(tx.gameSource.findUnique.mock.invocationCallOrder[0]);
        expect(lastLock).toBeLessThan(tx.gameSource.findMany.mock.invocationCallOrder[0]);
      });

      it('locks only the ids it names when its DataGateway has no upstream', async () => {
        stubMatch();
        db.dataGateway.findUnique.mockResolvedValue({ upstream: null } as never);

        await service.upsert(
          steamCopy({ crossReferences: [{ id: '71', upstream: Upstream.UPSTREAM_IGDB }] }),
          'gw-steam',
          null,
        );

        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      });

      // A query on another connection would wait on no lock, or run outside the
      // transaction while it holds one of the pool's connections.
      it.each([
        ['matches', () => stubMatch()],
        [
          'creates',
          () => {
            db.gameSource.findUnique.mockResolvedValue(null);
            tx.gameSource.findUnique.mockResolvedValue(null);
            tx.gameSource.findMany.mockResolvedValue([]);
            tx.game.create.mockResolvedValue({ id: 'game-new' } as never);
          },
        ],
      ])('runs every query of a transaction that %s on its own client', async (_label, arrange) => {
        arrange();
        let before: string[] = [];
        let after: string[] = [];
        db.$transaction.mockImplementation(async (run) => {
          before = queriesOn(db);
          const answer = await run(tx);
          after = queriesOn(db);
          return answer;
        });

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(after).toEqual(before);
        expect(queriesOn(tx)).toEqual(
          expect.arrayContaining(['gameSource.findUnique', 'gameSource.findMany', expect.stringMatching(/create$/)]),
        );
      });

      // The import that held the lock stored the link while this one waited.
      it('updates a game whose link another import of it stored first', async () => {
        const link = { ...EMPTY_LINK, id: 'link-igdb', game: STORED_GAME } as never;
        db.gameSource.findUnique.mockResolvedValueOnce(null).mockResolvedValue(link);
        tx.gameSource.findUnique.mockResolvedValue(link);

        const result = await service.upsert(steamCopy(), 'gw-steam', null);

        expect(result.gameId).toBe('game-portal');
        expect(tx.gameSource.findMany).not.toHaveBeenCalled();
        expect(tx.game.create).not.toHaveBeenCalled();
        expect(tx.gameSource.create).not.toHaveBeenCalled();
        expect(db.game.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ title: 'Portal 2 on Steam' }) }),
        );
      });

      it('creates a game and logs why, when several games match', async () => {
        db.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findMany.mockResolvedValue(
          ['game-a', 'game-b'].map((gameId) => ({
            gameId,
            game: { contentType: StoredContentType.BaseGame, gameSources: [] },
          })) as never,
        );
        tx.game.create.mockResolvedValue({ id: 'game-new' } as never);

        const result = await service.upsert(steamCopy(), 'gw-steam', null);

        expect(result.gameId).toBe('game-new');
        expect(log).toHaveBeenCalledTimes(1);
        const [[line]] = log.mock.calls;
        for (const part of ['several', 'gw-steam', '620', 'game-a', 'game-b']) {
          expect(line).toContain(part);
        }
      });
    });

    describe.each([
      ['the import that links it', stubMatch],
      [
        'a later import through that link',
        (game?: Partial<typeof STORED_GAME>, lists?: Partial<typeof NO_LISTS>) => {
          runsListsOnDb();
          db.gameSource.findUnique.mockResolvedValue(stubLaterLink(game, lists));
        },
      ],
    ])('%s', (_label, arrange) => {
      it('writes nothing to a game with no empty field', async () => {
        arrange();

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(db.game.update).not.toHaveBeenCalled();
      });

      it('fills an empty description, and writes no title', async () => {
        arrange({ description: null });

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(db.game.update).toHaveBeenCalledWith({
          where: { id: 'game-portal' },
          data: { description: 'From Steam' },
        });
      });

      // The game's first DataGateway stored them after this import read the game.
      it("fills only what is still empty under the game's lock", async () => {
        const game = { contentType: StoredContentType.Unknown, description: null, minPlayers: null, maxPlayers: null };
        arrange({ ...game, image: null } as never);
        db.game.findUniqueOrThrow.mockResolvedValue({
          ...STORED_GAME,
          image: null,
          minPlayers: null,
          _count: NO_LISTS,
        } as never);

        await service.upsert(steamCopy({ imageUrl: 'image-steam', minPlayers: 1, maxPlayers: 8 }), 'gw-steam', null);

        expect(db.game.update).toHaveBeenCalledTimes(1);
        expect(db.game.update).toHaveBeenCalledWith({
          where: { id: 'game-portal' },
          data: { image: 'image-steam' },
        });
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.game.findUniqueOrThrow.mock.invocationCallOrder[0],
        );
        expect(baseGameLinks.link).toHaveBeenCalledWith(
          expect.objectContaining({ contentType: StoredContentType.BaseGame }),
        );
      });

      it('fills an unknown content type and a missing game type, and links base games by them', async () => {
        arrange({ contentType: StoredContentType.Unknown, gameType: null });

        await service.upsert(steamCopy({ contentType: ContentType.CONTENT_TYPE_DLC }), 'gw-steam', null);

        expect(db.game.update).toHaveBeenCalledWith({
          where: { id: 'game-portal' },
          data: { contentType: StoredContentType.DLC, gameType: StoredGameType.VideoGame },
        });
        expect(baseGameLinks.link).toHaveBeenCalledWith(
          expect.objectContaining({ contentType: StoredContentType.DLC }),
        );
      });

      it('writes neither type when it sends neither', async () => {
        arrange({ contentType: StoredContentType.Unknown, gameType: null });

        await service.upsert(
          steamCopy({
            contentType: ContentType.CONTENT_TYPE_UNSPECIFIED,
            gameType: GameType.GAME_TYPE_UNSPECIFIED,
          }),
          'gw-steam',
          null,
        );

        expect(db.game.update).not.toHaveBeenCalled();
      });

      it('links base games by the content type the game has, not the one sent', async () => {
        arrange({ contentType: StoredContentType.Expansion });

        await service.upsert(steamCopy({ contentType: ContentType.CONTENT_TYPE_DLC }), 'gw-steam', null);

        expect(baseGameLinks.link).toHaveBeenCalledWith(
          expect.objectContaining({ contentType: StoredContentType.Expansion }),
        );
      });

      it('writes each list the game has none of', async () => {
        arrange();

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        for (const write of listWrites()) {
          expect(write).toHaveBeenCalledTimes(1);
        }
      });

      it.each([
        ['mechanics', () => db.gameMechanic.createMany],
        ['categories', () => db.gameCategory.createMany],
        ['families', () => db.gameFamily.createMany],
        ['designers', () => db.gameDesigner.createMany],
        ['artists', () => db.gameArtist.createMany],
        ['publishers', () => db.gamePublisher.createMany],
        ['dlc', () => db.gameDlc.create],
      ] as const)('leaves alone the %s of a game that has one, and writes the other lists', async (list, writeOf) => {
        arrange({}, { [list]: 1 });

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        for (const write of listWrites()) {
          expect(write).toHaveBeenCalledTimes(write === writeOf() ? 0 : 1);
        }
      });

      // Resolving an entry can add a record to the vocabulary.
      it('looks up no entry of a list it leaves alone', async () => {
        arrange({}, { mechanics: 1, categories: 1, families: 1, designers: 1, artists: 1, publishers: 1, dlc: 1 });

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        for (const write of listWrites()) {
          expect(write).not.toHaveBeenCalled();
        }

        expect(vocabulary.resolveForImport).not.toHaveBeenCalled();
        expect(personService.upsertDesigner).not.toHaveBeenCalled();
        expect(personService.upsertArtist).not.toHaveBeenCalled();
        expect(personService.upsertPublisher).not.toHaveBeenCalled();
        expect(db.gameDlcGatewayLink.findUnique).not.toHaveBeenCalled();
      });

      it('adds platform games and releases, and keeps the platform games the game has', async () => {
        arrange();
        const gameData = steamCopy();

        await service.upsert(gameData, 'gw-steam', null);

        expect(platformService.upsertPlatformGames).toHaveBeenCalledWith(
          'game-portal',
          gameData.platforms,
          gameData,
          'gw-steam',
          { keepExisting: true },
        );
        expect(platformService.upsertReleases).toHaveBeenCalledTimes(1);
      });

      it('gives a frozen game its platform games and releases, and nothing else', async () => {
        arrange({ contentType: StoredContentType.Unknown, description: null, frozenAt: new Date(), gameType: null });

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        expect(db.game.update).not.toHaveBeenCalled();
        for (const write of listWrites()) {
          expect(write).not.toHaveBeenCalled();
        }

        expect(platformService.upsertPlatformGames).toHaveBeenCalledWith(
          'game-portal',
          expect.anything(),
          expect.anything(),
          'gw-steam',
          { keepExisting: true },
        );
        expect(platformService.upsertReleases).toHaveBeenCalledTimes(1);
      });
    });

    describe('lists (#927)', () => {
      const newGame = () => {
        db.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findUnique.mockResolvedValue(null);
        tx.gameSource.findMany.mockResolvedValue([]);
        tx.game.create.mockResolvedValue({ id: 'game-new' } as never);
      };

      // A DataGateway that only fills may have written while this one resolved.
      it('replaces what a new game already holds with the lists of the import that created it', async () => {
        newGame();

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        const where = { where: { gameId: 'game-new' } };
        expect(db.gamePublisher.deleteMany).toHaveBeenCalledWith(where);
        expect(db.gamePublisher.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
          db.gamePublisher.createMany.mock.invocationCallOrder[0],
        );
        expect(db.gameDlc.deleteMany).toHaveBeenCalledWith({
          where: { gameId: 'game-new', gatewayLinks: { none: { gatewayId: 'gw-steam' } } },
        });
      });

      it('leaves a list it has no entry for as it is', async () => {
        newGame();

        await service.upsert(steamCopy(), 'gw-steam', null);

        expect(db.gamePublisher.deleteMany).not.toHaveBeenCalled();
        expect(db.gameDlc.deleteMany).not.toHaveBeenCalled();
      });

      // The first DataGateway wrote after the count that chose what to resolve.
      it("looks again under the game's lock before it fills a list", async () => {
        stubMatch();
        db.gamePublisher.count.mockResolvedValue(1);
        db.gameDlc.count.mockResolvedValue(1);

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.gamePublisher.count.mock.invocationCallOrder[0],
        );
        expect(db.gamePublisher.createMany).not.toHaveBeenCalled();
        expect(db.gameDlc.create).not.toHaveBeenCalled();
        expect(db.gameMechanic.createMany).toHaveBeenCalledTimes(1);
      });

      it("counts a DLC list of only this DataGateway's own as empty, so a later import completes it", async () => {
        stubMatch();

        await service.upsert(steamCopy(LISTS), 'gw-steam', null);

        const own = { gatewayLinks: { none: { gatewayId: 'gw-steam' } } };
        expect(db.game.findUniqueOrThrow.mock.calls[0][0].select?._count).toMatchObject({
          select: { dlc: { where: own } },
        });
        expect(db.gameDlc.count).toHaveBeenCalledWith({ where: { gameId: 'game-portal', ...own } });
      });
    });

    describe('the content type (#927)', () => {
      it("is kept by a first DataGateway's re-import that sends none", async () => {
        runsListsOnDb();
        db.gameSource.findUnique.mockResolvedValue({
          ...EMPTY_LINK,
          id: 'link-igdb',
          game: { ...STORED_GAME, contentType: StoredContentType.Unknown },
        } as never);
        // Another DataGateway filled it after this import read the game.
        db.game.update.mockResolvedValue({ contentType: StoredContentType.DLC } as never);

        await service.upsert(steamCopy({ contentType: ContentType.CONTENT_TYPE_UNSPECIFIED }), 'gw-igdb', null);

        expect(db.game.update.mock.calls[0][0].data.contentType).toBeUndefined();
        expect(baseGameLinks.link).toHaveBeenCalledWith(
          expect.objectContaining({ contentType: StoredContentType.DLC }),
        );
      });
    });

    describe("a later import through the game's first link", () => {
      const stubFirstLink = (game: Partial<typeof STORED_GAME> = {}) => {
        runsListsOnDb();
        db.gameSource.findUnique.mockResolvedValue({
          ...EMPTY_LINK,
          id: 'link-igdb',
          game: { ...STORED_GAME, ...game },
        } as never);
      };

      it('updates the game as it did before another DataGateway was linked', async () => {
        stubFirstLink();

        await service.upsert(steamCopy(LISTS), 'gw-igdb', null);

        expect(db.game.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ description: 'From Steam', title: 'Portal 2 on Steam' }),
          }),
        );
        for (const write of listWrites()) {
          expect(write).toHaveBeenCalledTimes(1);
        }

        expect(platformService.upsertPlatformGames.mock.calls[0][4]).toEqual({ keepExisting: false });
      });

      it('writes the lists of a frozen game', async () => {
        stubFirstLink({ frozenAt: new Date() });

        await service.upsert(steamCopy(LISTS), 'gw-igdb', null);

        expect(db.game.update).not.toHaveBeenCalled();
        for (const write of listWrites()) {
          expect(write).toHaveBeenCalledTimes(1);
        }

        expect(platformService.upsertPlatformGames.mock.calls[0][4]).toEqual({ keepExisting: false });
      });

      it("reads the game's links oldest first, to tell which one is its first", async () => {
        stubFirstLink();

        await service.upsert(steamCopy(), 'gw-igdb', null);

        const [[{ select }]] = db.gameSource.findUnique.mock.calls;
        expect(select?.game).toMatchObject({
          select: {
            gameSources: {
              where: { gateway: { is: { deletedAt: null } } },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              take: 1,
            },
          },
        });
      });
    });
  });

  // #971: every import stores the base game ids its DataGateway sent on its
  // DataGateway link, then links the game to its base games and its add-ons.
  describe('products that name the game (#1576)', () => {
    const linked = { externalId: bggGameData().externalId, gameId: 'game-1', gatewayId: GATEWAY_ID };

    // A product stored meanwhile looks for the game by its GameSource.
    it('links them to a new game, once its GameSource is stored', async () => {
      stubNewGameCreation('game-1');
      stubPlatformGameMap();
      // An array, not invocationCallOrder: the database mock's calls and this
      // spec's own are counted apart.
      const order: string[] = [];
      // The GameSource is stored by the write that creates the game.
      db.game.create.mockImplementation((async () => {
        order.push('store');
        return { id: 'game-1' };
      }) as never);
      productGameLinks.linkGame.mockImplementation(async () => {
        order.push('link');
      });

      await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(productGameLinks.linkGame).toHaveBeenCalledWith(linked);
      expect(order).toEqual(['store', 'link']);
    });

    it('links them to a game the game catalog already holds', async () => {
      stubExistingGame('game-1');
      stubPlatformGameMap();

      await service.upsert(bggGameData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(productGameLinks.linkGame).toHaveBeenCalledWith(linked);
    });
  });

  describe('base games', () => {
    const expansionData = (overrides: Partial<GameData> = {}) =>
      bggGameData({
        externalId: '926',
        title: 'Catan: 5-6 Player Extension',
        contentType: ContentType.CONTENT_TYPE_EXPANSION,
        baseGameExternalIds: ['13'],
        ...overrides,
      });

    beforeEach(() => stubPlatformGameMap(['platform-tabletop', 'pg-exp']));

    it('stores the base game ids its DataGateway sent on a new DataGateway link', async () => {
      stubNewGameCreation('game-expansion');

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gameSources: { create: expect.objectContaining({ externalId: '926', baseExternalIds: ['13'] }) },
          }),
        }),
      );
    });

    it('stores the base game ids on a DataGateway link that already exists', async () => {
      stubExistingGame('game-expansion');

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.gameSource.update).toHaveBeenCalledWith({
        where: { gatewayId_externalId: { gatewayId: GATEWAY_ID, externalId: '926' } },
        data: { ...NO_STORED_IDS, baseExternalIds: ['13'] },
      });
    });

    it('leaves an unchanged list of base game ids unwritten on a re-import (#971)', async () => {
      stubExistingGame('game-expansion', false, { baseExternalIds: ['13'] });

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.gameSource.update).not.toHaveBeenCalled();
      expect(baseGameLinks.link).toHaveBeenCalledWith(expect.objectContaining({ baseExternalIds: ['13'] }));
    });

    it('writes base game ids whose order changed, since the first is the primary base game (#971)', async () => {
      stubExistingGame('game-expansion', false, { baseExternalIds: ['143065', '13'] });

      await service.upsert(
        expansionData({ baseGameExternalIds: ['13', '143065'] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameSource.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { ...NO_STORED_IDS, baseExternalIds: ['13', '143065'] } }),
      );
    });

    it('stores the works-with, contents and bundle ids on a new DataGateway link (#1392, #1394)', async () => {
      stubNewGameCreation('game-linked');

      await service.upsert(
        bggGameData({ worksWithExternalIds: ['162886'], contentExternalIds: ['13'], bundleExternalIds: ['182880'] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gameSources: {
              create: expect.objectContaining({
                worksWithExternalIds: ['162886'],
                contentExternalIds: ['13'],
                bundleExternalIds: ['182880'],
              }),
            },
          }),
        }),
      );
    });

    // A works-with, contents or bundle id names a game the catalog may not
    // hold yet. Import stores the id and nothing more: the named game comes in
    // only when someone imports it, and the link is worked out at read time
    // (#1392, #1394).
    it('creates only the imported game, and no game or DataGateway link for the ids it names (#1392, #1394)', async () => {
      stubNewGameCreation('game-linked');
      const gameData = bggGameData({
        worksWithExternalIds: ['162886'],
        contentExternalIds: ['278'],
        bundleExternalIds: ['182880'],
      });

      await service.upsert(gameData, GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.create).toHaveBeenCalledTimes(1);
      expect(db.game.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            gameSources: {
              create: expect.objectContaining({ gatewayId: GATEWAY_ID, externalId: gameData.externalId }),
            },
          }),
        }),
      );
      for (const write of [
        db.game.createMany,
        db.game.createManyAndReturn,
        db.game.upsert,
        db.gameSource.create,
        db.gameSource.createMany,
        db.gameSource.createManyAndReturn,
        db.gameSource.upsert,
        db.gameSource.update,
        db.gameSource.updateMany,
      ]) {
        expect(write).not.toHaveBeenCalled();
      }

      // Nor are the named ids handed to the base game links as base games.
      expect(baseGameLinks.link).toHaveBeenCalledWith(expect.objectContaining({ baseExternalIds: [] }));
    });

    it('updates the stored ids on a re-import when any list changed (#1392, #1394)', async () => {
      stubExistingGame('game-linked');

      await service.upsert(bggGameData({ worksWithExternalIds: ['162886'] }), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.gameSource.update).toHaveBeenCalledWith({
        where: { gatewayId_externalId: { gatewayId: GATEWAY_ID, externalId: bggGameData().externalId } },
        data: {
          baseExternalIds: [],
          worksWithExternalIds: ['162886'],
          contentExternalIds: [],
          bundleExternalIds: [],
        },
      });
    });

    it('writes nothing to the DataGateway link when no list changed (#1392, #1394)', async () => {
      stubExistingGame('game-linked', false, {
        worksWithExternalIds: ['162886'],
        contentExternalIds: ['13'],
        bundleExternalIds: ['182880'],
      });

      await service.upsert(
        bggGameData({ worksWithExternalIds: ['162886'], contentExternalIds: ['13'], bundleExternalIds: ['182880'] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.gameSource.update).not.toHaveBeenCalled();
    });

    it('stores the ids for a frozen game too (#1392, #1394)', async () => {
      stubExistingGame('game-frozen', true);

      await service.upsert(bggGameData({ contentExternalIds: ['13'] }), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.update).not.toHaveBeenCalled();
      expect(db.gameSource.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ contentExternalIds: ['13'] }) }),
      );
    });

    it('stores base game ids and links a frozen game without updating its data', async () => {
      stubExistingGame('game-frozen', true);

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.game.update).not.toHaveBeenCalled();
      expect(db.gameSource.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { ...NO_STORED_IDS, baseExternalIds: ['13'] } }),
      );
      expect(baseGameLinks.link).toHaveBeenCalledWith(expect.objectContaining({ gameId: 'game-frozen' }));
    });

    it('stores the base game ids on the DataGateway link that won a concurrent import', async () => {
      db.gameSource.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...EMPTY_LINK, game: { ...FIRST_LINK, id: 'game-raced', frozenAt: null } } as never);
      db.game.create.mockRejectedValue(uniqueViolation());

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(db.gameSource.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { ...NO_STORED_IDS, baseExternalIds: ['13'] } }),
      );
    });

    it('links the game once its DataGateway link holds the base game ids', async () => {
      const order: string[] = [];
      stubExistingGame('game-expansion');
      db.gameSource.update.mockImplementation((async () => order.push('store')) as never);
      baseGameLinks.link.mockImplementation(async () => {
        order.push('link');
        return { baseGameIds: [], isExpansion: false };
      });

      await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(order).toEqual(['store', 'link']);
    });

    it('links the game with its stored content type and the base game ids its DataGateway sent', async () => {
      stubNewGameCreation('game-expansion');

      await service.upsert(
        expansionData({ contentType: ContentType.CONTENT_TYPE_DLC, baseGameExternalIds: ['13', '143065'] }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(baseGameLinks.link).toHaveBeenCalledWith({
        gameId: 'game-expansion',
        gatewayId: GATEWAY_ID,
        externalId: '926',
        contentType: StoredContentType.DLC,
        baseExternalIds: ['13', '143065'],
      });
    });

    // A frozen game keeps its stored content type on re-import, and the add-on
    // links read that type, so the link step gates on it too, never on the one
    // its DataGateway sent (#1391).
    it('links a frozen game with the content type it keeps, not the one its DataGateway sent (#1391)', async () => {
      db.gameSource.findUnique.mockResolvedValue({
        ...EMPTY_LINK,
        baseExternalIds: ['13'],
        game: { ...FIRST_LINK, id: 'game-frozen', frozenAt: new Date(), contentType: StoredContentType.BaseGame },
      } as never);

      await service.upsert(
        expansionData({ contentType: ContentType.CONTENT_TYPE_DLC }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.game.update).not.toHaveBeenCalled();
      expect(baseGameLinks.link).toHaveBeenCalledWith(
        expect.objectContaining({ gameId: 'game-frozen', contentType: StoredContentType.BaseGame }),
      );
    });

    it('links a game that is not frozen with the content type its re-import writes (#1391)', async () => {
      db.gameSource.findUnique.mockResolvedValue({
        ...EMPTY_LINK,
        baseExternalIds: ['13'],
        game: { ...FIRST_LINK, id: 'game-existing', frozenAt: null, contentType: StoredContentType.BaseGame },
      } as never);

      await service.upsert(
        expansionData({ contentType: ContentType.CONTENT_TYPE_DLC }),
        GATEWAY_ID,
        ContentFormat.PlainText,
      );

      expect(db.game.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ contentType: StoredContentType.DLC }) }),
      );
      expect(baseGameLinks.link).toHaveBeenCalledWith(expect.objectContaining({ contentType: StoredContentType.DLC }));
    });

    it("passes the batch's choices to the link step (#122)", async () => {
      stubNewGameCreation('game-expansion');
      const choices = { fallbackBaseExternalIds: ['13', '822'] };

      await service.upsert(expansionData({ baseGameExternalIds: [] }), GATEWAY_ID, ContentFormat.PlainText, choices);

      expect(baseGameLinks.link).toHaveBeenCalledWith(expect.objectContaining(choices));
    });

    it('reports the base games linked and the base game to add', async () => {
      stubNewGameCreation('game-expansion');
      baseGameLinks.link.mockResolvedValue({ baseGameIds: [], baseGameToAdd: '13', isExpansion: true });

      const result = await service.upsert(expansionData(), GATEWAY_ID, ContentFormat.PlainText);

      expect(result).toMatchObject({
        gameId: 'game-expansion',
        baseGameIds: [],
        baseGameToAdd: '13',
        isExpansion: true,
      });
    });
  });
});
