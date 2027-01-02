import type { DatabaseService, Prisma } from '@bge/database';
import { AuthType, ContentType, InitiatorType, JobStatus, JobType, Upstream } from '@bge/database';
import {
  BaseGameLinkService,
  completeImportJob,
  GameUpsertService,
  PersonUpsertService,
  PlatformUpsertService,
  ProductGameLinkService,
  ReleaseGraphResolver,
} from '@bge/game-import';
import { LanguageLinkService } from '@bge/language';
import { ServiceAccountService } from '@bge/services';
import { VocabularyLinkService } from '@bge/vocabulary';
import * as proto from '@boardgamesempire/proto-gateway';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * One game imported through two DataGateways, against Postgres (#927), with the
 * worker's own services. IGDB names the game's Steam app; Steam names nothing.
 */
describe('a game two DataGateways bring (#927)', () => {
  const ROUNDS = 10;

  let db: TestDatabase;
  let client: DatabaseService;
  let games: GameUpsertService;
  let persons: PersonUpsertService;
  let igdb: string;
  let steam: string;

  beforeAll(() => {
    db = createTestDatabase();
    client = db.client as unknown as DatabaseService;
    const vocabulary = new VocabularyLinkService(client);
    persons = new PersonUpsertService(client);
    games = new GameUpsertService(
      client,
      vocabulary,
      persons,
      new PlatformUpsertService(client, new LanguageLinkService(client), new ReleaseGraphResolver(), vocabulary),
      new ServiceAccountService(client),
      new BaseGameLinkService(client),
      new ProductGameLinkService(client),
    );
  });

  const addDataGateway = async (upstream: Upstream) => {
    const { id } = await db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
        upstream,
      },
      select: { id: true },
    });

    return id;
  };

  beforeEach(async () => {
    // Every server has it by the time anyone imports.
    await new ServiceAccountService(client).ensure();
    igdb = await addDataGateway(Upstream.IGDB);
    steam = await addDataGateway(Upstream.Steam);
  });

  afterAll(async () => {
    await db.close();
  });

  // A seeded platform: a new one would outlive this test, since no sweep
  // empties that table. It is digital, so its solo play comes from the player
  // count sent.
  const platforms = [
    {
      externalId: 'platform',
      name: 'Tabletop Simulator',
      platformType: proto.PlatformType.PLATFORM_TYPE_VIRTUAL_TABLETOP,
    },
  ];

  /** The game as IGDB sends it, naming its Steam app. */
  const fromIgdb = (app = '620', overrides: Partial<proto.GameData> = {}) =>
    ({
      externalId: `igdb-${app}`,
      title: `Portal ${app}`,
      contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
      gameType: proto.GameType.GAME_TYPE_VIDEO_GAME,
      description: 'From IGDB',
      minPlayers: 1,
      maxPlayers: 2,
      platforms,
      publishers: [{ externalId: 'igdb-publisher', name: 'Valve' }],
      dlc: [{ externalId: `igdb-dlc-${app}`, name: 'IGDB DLC', releases: [] }],
      crossReferences: [{ id: app, upstream: proto.Upstream.UPSTREAM_STEAM }],
      ...overrides,
    }) as unknown as proto.GameData;

  /** The same game as Steam sends it: no player count, and a field IGDB lacks. */
  const fromSteam = (app = '620') =>
    ({
      externalId: app,
      title: `Portal ${app} on Steam`,
      contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
      gameType: proto.GameType.GAME_TYPE_VIDEO_GAME,
      description: 'From Steam',
      imageUrl: 'https://example.com/steam.png',
      platforms,
      publishers: [{ externalId: 'steam-publisher', name: 'Valve Corporation' }],
      dlc: [{ externalId: `steam-dlc-${app}`, name: 'Steam DLC', releases: [] }],
      crossReferences: [],
    }) as unknown as proto.GameData;

  const importIgdb = (app?: string) => games.upsert(fromIgdb(app), igdb, null);
  const importSteam = (app?: string) => games.upsert(fromSteam(app), steam, null);

  /** Completes an import job of what `gatewayId` sent, as the worker does. */
  const complete = async (gatewayId: string, { externalId, title }: proto.GameData, gameId: string) => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID() },
      select: { id: true },
    });
    const { id: jobId } = await db.client.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Running,
        initiatorType: InitiatorType.System,
        batchId,
        payload: {},
      },
      select: { id: true },
    });

    return completeImportJob(
      client,
      jobId,
      { gameId, gameTitle: title, platformGames: [], thumbnail: null },
      { gatewayId, externalId },
    );
  };

  const catalog = () =>
    db.client.game.findMany({
      select: {
        id: true,
        title: true,
        description: true,
        image: true,
        minPlayers: true,
        maxPlayers: true,
        gameSources: { select: { gatewayId: true }, orderBy: { createdAt: 'asc' } },
        platformGames: { select: { supportsSolo: true } },
        publishers: { select: { publisher: { select: { name: true } } } },
      },
    });

  it('is one game with two links, imported from IGDB and then from Steam', async () => {
    const first = await importIgdb();
    const second = await importSteam();

    expect(second.gameId).toBe(first.gameId);
    expect(await catalog()).toEqual([
      {
        id: first.gameId,
        title: 'Portal 620',
        description: 'From IGDB',
        // IGDB sent none, so Steam's fills it.
        image: 'https://example.com/steam.png',
        minPlayers: 1,
        maxPlayers: 2,
        gameSources: [{ gatewayId: igdb }, { gatewayId: steam }],
        platformGames: [{ supportsSolo: true }],
        publishers: [{ publisher: { name: 'Valve' } }],
      },
    ]);
  });

  it('is one game with two links, imported from Steam and then from IGDB', async () => {
    const first = await importSteam();
    const second = await importIgdb();

    expect(second.gameId).toBe(first.gameId);
    expect(await catalog()).toEqual([
      {
        id: first.gameId,
        title: 'Portal 620 on Steam',
        description: 'From Steam',
        image: 'https://example.com/steam.png',
        // Steam sent no player count.
        minPlayers: 1,
        maxPlayers: 2,
        gameSources: [{ gatewayId: steam }, { gatewayId: igdb }],
        platformGames: [{ supportsSolo: false }],
        publishers: [{ publisher: { name: 'Valve Corporation' } }],
      },
    ]);
  });

  it('keeps what IGDB set when Steam is imported again', async () => {
    await importIgdb();
    await importSteam();
    const before = await catalog();

    await importSteam();

    const after = await catalog();
    expect(after).toEqual(before);
    // Named too: an import that overwrote the game would do it both times.
    expect(after).toMatchObject([
      {
        title: 'Portal 620',
        description: 'From IGDB',
        platformGames: [{ supportsSolo: true }],
        publishers: [{ publisher: { name: 'Valve' } }],
      },
    ]);
  });

  it('takes an update from IGDB, its first DataGateway, after Steam is linked', async () => {
    const { gameId } = await importIgdb();
    await importSteam();

    await games.upsert(fromIgdb('620', { title: 'Portal 2', description: 'New' }), igdb, null);

    expect(await catalog()).toMatchObject([{ id: gameId, title: 'Portal 2', description: 'New' }]);
  });

  it('is announced as new by the first import alone', async () => {
    const first = await importIgdb();
    await expect(complete(igdb, fromIgdb(), first.gameId)).resolves.toEqual({ addedToCatalog: true, completed: true });

    const second = await importSteam();
    await expect(complete(steam, fromSteam(), second.gameId)).resolves.toEqual({
      addedToCatalog: false,
      completed: true,
    });
  });

  it('announces a game its first import failed to, by the import that completes', async () => {
    await importIgdb();
    const { gameId } = await importSteam();

    await expect(complete(steam, fromSteam(), gameId)).resolves.toEqual({ addedToCatalog: true, completed: true });
    await expect(complete(igdb, fromIgdb(), gameId)).resolves.toEqual({ addedToCatalog: false, completed: true });
  });

  it('keeps the content type another DataGateway filled when its first sends none', async () => {
    const untyped = fromIgdb('620', { contentType: proto.ContentType.CONTENT_TYPE_UNSPECIFIED });
    await games.upsert(untyped, igdb, null);
    await importSteam();

    await games.upsert(untyped, igdb, null);

    expect(await db.client.game.findMany({ select: { contentType: true } })).toEqual([
      { contentType: ContentType.BaseGame },
    ]);
  });

  it('completes a DLC list, and keeps a release, on a later import of the second DataGateway', async () => {
    const release = (editionName?: string) =>
      ({
        externalId: '',
        platform: platforms[0],
        editionName,
        localizations: [],
        languages: [],
      }) as unknown as proto.GameReleaseData;
    const dlc = (...names: string[]) =>
      names.map((name) => ({ externalId: name, name, releases: [] }) as unknown as proto.DlcData);
    await games.upsert(fromIgdb('620', { dlc: [], releases: [release('Original')] }), igdb, null);
    await games.upsert({ ...fromSteam(), dlc: dlc('one'), releases: [release()] }, steam, null);

    await games.upsert({ ...fromSteam(), dlc: dlc('one', 'two') }, steam, null);

    expect(await db.client.gameDlc.findMany({ select: { name: true }, orderBy: { name: 'asc' } })).toEqual([
      { name: 'one' },
      { name: 'two' },
    ]);
    expect(await db.client.gameRelease.findMany({ select: { editionName: true } })).toEqual([
      { editionName: 'Original' },
    ]);
  });

  it('lets a DataGateway take over from a deleted one of the same upstream', async () => {
    const { gameId } = await importIgdb();
    await db.client.dataGateway.update({ where: { id: igdb }, data: { deletedAt: new Date() } });
    const replacement = await addDataGateway(Upstream.IGDB);

    await games.upsert(fromIgdb('620', { title: 'Portal 2' }), replacement, null);

    expect(await catalog()).toMatchObject([{ id: gameId, title: 'Portal 2' }]);
  });

  // The second import waits on the locks, not for the first's lists, so it can
  // fill them before the first has written any.
  it("has its first DataGateway's lists when the second writes before it", async () => {
    const upsertPublisher = persons.upsertPublisher.bind(persons);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let resolving: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (resolving = resolve));
    const spy = jest.spyOn(persons, 'upsertPublisher').mockImplementationOnce(async (...args) => {
      resolving();
      await released;
      return upsertPublisher(...args);
    });

    try {
      const first = importIgdb();
      await reached;
      const second = await importSteam();
      release();

      expect((await first).gameId).toBe(second.gameId);
      expect(
        await db.client.game.findMany({
          select: {
            publishers: { select: { publisher: { select: { name: true } } } },
            dlc: { select: { name: true } },
          },
        }),
      ).toEqual([{ publishers: [{ publisher: { name: 'Valve' } }], dlc: [{ name: 'IGDB DLC' }] }]);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('is one game when both import it at once', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const app = `app-${round}`;

      const [first, second] = await Promise.all([importIgdb(app), importSteam(app)]);

      expect(second.gameId).toBe(first.gameId);
      expect(await db.client.game.count()).toBe(round + 1);
      expect(await db.client.gameSource.count({ where: { gameId: first.gameId } })).toBe(2);

      // Whichever came first, the game is as if the other came after it.
      const game = await db.client.game.findUniqueOrThrow({
        where: { id: first.gameId },
        select: {
          title: true,
          gameSources: { select: { gatewayId: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 1 },
          publishers: { select: { publisher: { select: { name: true } } } },
          dlc: { select: { name: true } },
        },
      });
      const igdbFirst = game.gameSources[0].gatewayId === igdb;
      expect(game).toMatchObject({
        title: igdbFirst ? `Portal ${app}` : `Portal ${app} on Steam`,
        publishers: [{ publisher: { name: igdbFirst ? 'Valve' : 'Valve Corporation' } }],
        dlc: [{ name: igdbFirst ? 'IGDB DLC' : 'Steam DLC' }],
      });
    }
  });

  // A game has one link per item at an upstream. The two imports lock different
  // ids, and each finds the IGDB game before the other has linked it.
  it('links one of two Steam apps the game names when both are imported at once', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const apps = [`app-${round}-a`, `app-${round}-b`];
      const { gameId } = await games.upsert(
        fromIgdb(`app-${round}`, {
          crossReferences: apps.map((id) => ({ id, upstream: proto.Upstream.UPSTREAM_STEAM })),
        }),
        igdb,
        null,
      );

      const imported = await Promise.all(apps.map((app) => importSteam(app)));

      expect(await db.client.gameSource.count({ where: { gameId, gatewayId: steam } })).toBe(1);
      expect(imported.filter((result) => result.gameId === gameId)).toHaveLength(1);
      expect(await db.client.game.count()).toBe(2 * (round + 1));
    }
  });

  /**
   * Runs `importing` while another transaction has written and not committed,
   * and commits once the import waits for it: what the import read before that
   * is then out of date.
   */
  const whileItWaits = async (
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
    importing: () => Promise<unknown>,
  ) => {
    let running: Promise<unknown> = Promise.resolve();
    await db.client.$transaction(
      async (tx) => {
        await write(tx);
        running = importing();
        // Awaited below; this only keeps an early failure from going unhandled.
        running.catch(() => undefined);

        for (let look = 0; look < 200; look += 1) {
          const [{ waiting }] = await db.client.$queryRaw<[{ waiting: number }]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (waiting > 0) {
            return;
          }

          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error('The import never waited for the other transaction');
      },
      { timeout: 15_000 },
    );

    await running;
  };

  it('fills no field its first DataGateway stored after the second read the game', async () => {
    const { gameId } = await games.upsert(fromIgdb('620', { description: undefined }), igdb, null);
    await games.upsert({ ...fromSteam(), description: undefined }, steam, null);

    await whileItWaits(
      (tx) => tx.game.update({ where: { id: gameId }, data: { description: 'From IGDB' } }),
      () => importSteam(),
    );

    expect(await catalog()).toMatchObject([{ description: 'From IGDB' }]);
  });

  it('leaves a release its first DataGateway stored after the second began as it is', async () => {
    const { gameId } = await importIgdb();
    await importSteam();
    const { id: platformGameId } = await db.client.platformGame.findFirstOrThrow({ where: { gameId } });
    const [english, french] = await Promise.all(
      ['en', 'fr'].map((tag) => db.client.languageTag.findFirstOrThrow({ where: { tag }, select: { id: true } })),
    );
    await db.client.gameRelease.create({ data: { platformGameId, editionKey: 'theirs' } });
    const release = (overrides: Partial<proto.GameReleaseData>) =>
      ({
        platform: platforms[0],
        localizations: [],
        languages: [{ externalId: 'fr', name: 'French', ietfTag: 'fr' }],
        ...overrides,
      }) as unknown as proto.GameReleaseData;

    await whileItWaits(
      (tx) =>
        tx.gameRelease.create({
          data: { platformGameId, editionKey: 'shared', languages: { create: { languageTagId: english.id } } },
        }),
      () =>
        games.upsert(
          {
            ...fromSteam(),
            releases: [
              release({ externalId: 'theirs' }),
              release({ externalId: 'shared', parentEditionExternalId: 'theirs' }),
            ],
          },
          steam,
          null,
        ),
    );

    expect(
      await db.client.gameRelease.findMany({
        select: { editionKey: true, parentReleaseId: true, languages: { select: { languageTagId: true } } },
        orderBy: { editionKey: 'asc' },
      }),
    ).toEqual([
      { editionKey: 'shared', parentReleaseId: null, languages: [{ languageTagId: english.id }] },
      // It had no language, so it was given the one sent.
      { editionKey: 'theirs', parentReleaseId: null, languages: [{ languageTagId: french.id }] },
    ]);
  });

  it('finds a platform game and a language its first DataGateway stored after the second began', async () => {
    const { gameId } = await games.upsert(fromIgdb('620', { platforms: [] }), igdb, null);
    const { id: platformId } = await db.client.platform.findFirstOrThrow({
      where: { name: platforms[0].name },
      select: { id: true },
    });
    const { id: languageTagId } = await db.client.languageTag.findUniqueOrThrow({ where: { tag: 'fr' } });
    const sent = {
      ...fromSteam(),
      releases: [
        {
          externalId: 'theirs',
          platform: platforms[0],
          localizations: [],
          languages: [{ externalId: 'fr', name: 'French', ietfTag: 'fr' }],
        },
      ],
    } as unknown as proto.GameData;

    await whileItWaits(
      (tx) => tx.platformGame.create({ data: { gameId, platformId, supportsSolo: true } }),
      () => games.upsert({ ...sent, releases: [] }, steam, null),
    );
    const platformGames = await db.client.platformGame.findMany({ select: { id: true, supportsSolo: true } });
    expect(platformGames).toEqual([{ id: expect.any(String), supportsSolo: true }]);

    const [{ id: platformGameId }] = platformGames;
    const { id: releaseId } = await db.client.gameRelease.create({ data: { platformGameId, editionKey: 'theirs' } });
    await whileItWaits(
      (tx) => tx.gameReleaseLanguage.create({ data: { releaseId, languageTagId } }),
      () => games.upsert(sent, steam, null),
    );
    expect(await db.client.gameReleaseLanguage.findMany({ select: { languageTagId: true } })).toEqual([
      { languageTagId },
    ]);
  });

  // Each replaces the whole set, so the second has to find what the first
  // stored, not what it read before.
  it('stores the cross-references of two imports of one item that replace them at once', async () => {
    await importIgdb();

    for (let round = 0; round < ROUNDS; round += 1) {
      const resent = fromIgdb('620', {
        crossReferences: [
          { id: '620', upstream: proto.Upstream.UPSTREAM_STEAM },
          { id: `extra-${round}`, upstream: proto.Upstream.UPSTREAM_STEAM },
        ],
      });

      await Promise.all([games.upsert(resent, igdb, null), games.upsert(resent, igdb, null)]);

      const stored = await db.client.gameCrossReference.findMany({
        select: { itemId: true },
        orderBy: { itemId: 'asc' },
      });
      expect(stored.map(({ itemId }) => itemId)).toEqual(['620', `extra-${round}`]);
    }
  });
});
