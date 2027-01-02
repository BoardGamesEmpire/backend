import type { Game } from '@bge/database';
import {
  Action,
  ADD_ON_CONTENT_TYPES,
  ContentType,
  GAME_SUMMARY_SELECT,
  Prisma,
  Reach,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import { RandomSampleQueryDto } from '@bge/shared';
import type { MockAbilityService, MockDatabaseService, PageQueryInit } from '@bge/testing';
import {
  batchTransactionCall,
  boundPageQuery,
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  MOCK_ACTING_USER_ID,
} from '@bge/testing';
import type { HttpException } from '@nestjs/common';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { CreateGameDto, UpdateGameDto } from './dto';
import { GAME_DESCRIPTION_MAX_LENGTH, ListGamesQueryDto } from './dto';
import { GAME_DETAIL_INCLUDE } from './game-detail.include';
import { gameListScope } from './game-list-scope';
import { GameService } from './game.service';
import { LINKED_GAME_SELECT } from './linked-game.select';
import { PLATFORM_GAME_DETAIL_SELECT } from './platform-game-detail.select';

const COND = { id: 'sentinel-condition' };

const dependentRecordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('Record to fetch not found', { code: 'P2025', clientVersion: 'test' });

// The projection `updateGame` reads before it writes.
const userOwned = { createdBy: { isServiceAccount: false } } as never;
const serviceOwned = { createdBy: { isServiceAccount: true } } as never;
const userOwnedDescribed = (description: string) => ({ description, createdBy: { isServiceAccount: false } }) as never;

describe('GameService', () => {
  let service: GameService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser' | 'invalidateUsers'>>;
  let compose: jest.SpyInstance;
  // The service's log lines by level: a refusal the route is specified to
  // give logs nothing at error level, and a failure still does (#238).
  let errorLog: jest.SpyInstance;
  let debugLog: jest.SpyInstance;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    debugLog = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    permissions = {
      invalidateUser: jest.fn().mockResolvedValue(undefined),
      invalidateUsers: jest.fn().mockResolvedValue(undefined),
    };

    const ctx = await createTestingModuleWithDb({
      providers: [
        GameService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the list actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(GameService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
    // Both game routes read expansion links (#1069); a game with none is the default.
    db.gameExpansion.findMany.mockResolvedValue([]);
    // `GET /games/:id` reads the game's DataGateway links for its works-with
    // links, contents and bundles (#1392, #1394); a game with none is the default.
    db.gameSource.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.clearAllMocks();
    errorLog.mockRestore();
    debugLog.mockRestore();
  });

  /**
   * #513. `GET /games` used to take the caller's ceiling as its answer set, so
   * a plain user listed the Public games and their own, but staff listed
   * every private game on the server through `read:public_content`, and the
   * Owner through `manage:all`. It now declares that first set for everyone,
   * and the ceiling only clips it. The by-id read is unchanged, so a game
   * dropped from staff's list stays readable by id.
   *
   * `Game`'s envelope is guarded, so a regression that stops this read
   * composing answers 500 at the envelope rather than returning too much. That
   * is why the first test pins the composer call itself.
   */
  describe('getGames, as a converted game list', () => {
    // Built as the global pipe builds it, so the DTO's own defaults apply.
    const listQuery = (init: PageQueryInit<ListGamesQueryDto>) => boundPageQuery(ListGamesQueryDto, init);
    const read = () => service.getGames(listQuery({ limit: 20 }));

    beforeEach(() => {
      db.game.findMany.mockResolvedValue([]);
      db.game.count.mockResolvedValue(0);
    });

    it('asks the composer for its where clause, declaring the list scope of the acting user', async () => {
      await read();

      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, gameListScope(MOCK_ACTING_USER_ID));
    });

    // Asking is not enough: the query has to use the answer. The ceiling stays
    // ANDed in, because for an `apiKey` actor it carries the key ∩ owner floor.
    it('queries with the composed clause, the ceiling clipping its scope rather than supplying it', async () => {
      await read();

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...gameListScope(MOCK_ACTING_USER_ID), AND: [COND] },
        }),
      );
    });

    // #372: `total` is only trustworthy against the rows because both come
    // from one snapshot, and nothing in the read itself enforces that — the
    // mock resolves the operation array at any isolation level, so a
    // regression to the Prisma default would be invisible without pinning it
    // here. A count over a wider `where` reports a total the caller can never
    // page to.
    it('counts through the same where as the rows, in one REPEATABLE READ transaction', async () => {
      db.game.count.mockResolvedValue(7);

      const page = await read();

      const [findManyArgs] = db.game.findMany.mock.calls[0] as [{ where: unknown }];
      expect(db.game.count).toHaveBeenCalledWith({ where: findManyArgs.where });
      expect(page).toEqual({ rows: [], total: 7 });

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // #959: a client that names no sort keeps today's order. The query DTO
    // supplies the title default; the service has no fallback of its own.
    it('orders by title, then id, when no sort is named', async () => {
      await read();

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ title: 'asc' }, { id: 'asc' }] }),
      );
    });

    // #959: newest first, the id deciding between games added in the same millisecond.
    it('orders newest first, then id descending, for the newest sort', async () => {
      await service.getGames(listQuery({ limit: 20, sort: 'newest' }));

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      );
    });

    // #959: a sort reorders the list and never widens it.
    it('reads the same set under either sort', async () => {
      await service.getGames(listQuery({ limit: 20, sort: 'title' }));
      await service.getGames(listQuery({ limit: 20, sort: 'newest' }));

      const [[byTitle], [byNewest]] = db.game.findMany.mock.calls as [[{ where: unknown }], [{ where: unknown }]];
      expect(byNewest.where).toEqual(byTitle.where);
      expect(db.game.count).toHaveBeenNthCalledWith(2, { where: byTitle.where });
    });

    describe("each row's base games (#1069)", () => {
      const page = [
        { id: 'g1', contentType: ContentType.StandaloneExpansion },
        { id: 'g2', contentType: ContentType.BaseGame },
      ] as Game[];

      beforeEach(() => {
        db.game.findMany.mockResolvedValue(page);
        db.game.count.mockResolvedValue(2);
      });

      // A base-game id on a row then always means "this game is on some page
      // of your list", so a client can tell a base game it hasn't paged to yet
      // from one it will never see. The read runs after the page's
      // transaction: the links describe rows already chosen, and a link
      // removed between the two reads only removes a name. Only the page's
      // add-ons are read: a base game lists none (#1391).
      it("reads the page's base-game links through the same where as the page, so a base game is named only when it is listed (#1069)", async () => {
        await read();

        const [findManyArgs] = db.game.findMany.mock.calls[0] as [{ where: unknown }];
        expect(db.gameExpansion.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { expansionGameId: { in: ['g1'] }, baseGame: { is: findManyArgs.where } },
          }),
        );
        expect(batchTransactionCall(db).operations).toHaveLength(2);
      });

      // The link carries no isStandalone of its own: the row's content type
      // decides it, the same on every link of the add-on (#1391).
      it("gives every row baseGames, empty when it has no visible link, each with the row's isStandalone (#1069, #1391)", async () => {
        db.gameExpansion.findMany.mockResolvedValue([{ expansionGameId: 'g1', baseGameId: 'b1' }] as never);

        const result = await read();

        expect(result.rows).toEqual([
          { ...page[0], baseGames: [{ gameId: 'b1', isStandalone: true }] },
          { ...page[1], baseGames: [] },
        ]);
      });

      it('issues no link read for an empty page (#1069)', async () => {
        db.game.findMany.mockResolvedValue([]);
        db.game.count.mockResolvedValue(0);

        const result = await read();

        expect(result.rows).toEqual([]);
        expect(db.gameExpansion.findMany).not.toHaveBeenCalled();
      });
    });

    // PROVISIONAL (#395). Half of the scope is the caller's own games, which
    // has no meaning for an actor with no user behind it. The refusal must
    // stay one rather than soften into a page of Public games, which would
    // settle #395's question by accident. The key is the read's own, not the
    // write-flavoured one `getActingUserId` throws.
    it('refuses an actor kind with no user behind it rather than answering a page of Public games', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await read().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.game.findMany).not.toHaveBeenCalled();
    });
  });

  /**
   * #961. What a new member's home page shows: a uniform sample of the set
   * `GET /games` lists, read one game per random offset so nothing loads the
   * whole game catalog.
   */
  describe('getRandomGames (#961)', () => {
    // The transaction's own client, apart from `db`, so a read that escaped
    // the snapshot would land on `db` and show.
    let tx: MockDatabaseService;

    const sampleOf = (size: number) => service.getRandomGames(Object.assign(new RandomSampleQueryDto(), { size }));
    const gameIds = (count: number) =>
      Array.from({ length: count }, (_, index) => `g-${String(index).padStart(2, '0')}`);

    // Reads as Prisma's cursor does: `skip` games on from the cursor's game,
    // or from the first game without one.
    const walkOver = (ids: string[]) =>
      (async (args: { cursor?: { id: string }; skip: number }) => {
        const id = ids[(args.cursor ? ids.indexOf(args.cursor.id) : 0) + args.skip];

        return id === undefined ? null : { id };
      }) as never;

    beforeEach(() => {
      tx = createMockDatabaseService();
      db.$transaction.mockImplementation(((fn: (client: MockDatabaseService) => Promise<unknown>) => fn(tx)) as never);
      tx.game.count.mockResolvedValue(30);
      tx.game.findFirst.mockImplementation(walkOver(gameIds(30)));
    });

    it("asks the composer for the game list's intrinsic scope for the acting user", async () => {
      await sampleOf(10);

      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, gameListScope(MOCK_ACTING_USER_ID));
    });

    // The offsets index the counted set, so the count and every read must see
    // one set: the same where, in one snapshot.
    it('counts and reads through the same where, in one REPEATABLE READ transaction', async () => {
      await sampleOf(10);

      expect(db.$transaction.mock.calls[0][1 as never]).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });

      const [[countArgs]] = tx.game.count.mock.calls as [[{ where: unknown }]];
      expect(countArgs.where).toEqual({ ...gameListScope(MOCK_ACTING_USER_ID), AND: [COND] });
      for (const [args] of tx.game.findFirst.mock.calls as [{ where: unknown }][]) {
        expect(args.where).toBe(countArgs.where);
      }

      expect(db.game.count).not.toHaveBeenCalled();
      expect(db.game.findFirst).not.toHaveBeenCalled();
    });

    it('reads min(size, count) distinct offsets, each ordered by id with the summary select', async () => {
      const games = await sampleOf(10);

      expect(tx.game.findFirst).toHaveBeenCalledTimes(10);
      for (const [args] of tx.game.findFirst.mock.calls) {
        expect(args).toEqual(expect.objectContaining({ orderBy: { id: 'asc' }, select: GAME_SUMMARY_SELECT }));
      }

      expect(games).toHaveLength(10);
      expect(new Set(games.map((game) => game.id)).size).toBe(10);
      expect(games.every((game) => gameIds(30).includes(game.id))).toBe(true);
    });

    // A read at offset k walks k games, so each read starts from the game the
    // last one found and the sample walks the set once.
    it('walks the offsets in id order, each read starting from the game the last one found', async () => {
      await sampleOf(10);

      const calls = tx.game.findFirst.mock.calls as [{ cursor?: { id: string }; skip: number }][];
      const found = (await Promise.all(tx.game.findFirst.mock.results.map((result) => result.value))) as {
        id: string;
      }[];
      expect(calls[0][0].cursor).toBeUndefined();
      for (const [index, [args]] of calls.slice(1).entries()) {
        expect(args.cursor).toEqual({ id: found[index].id });
        expect(args.skip).toBeGreaterThan(0);
      }
    });

    // Fewer games than size: each comes back once, none twice.
    it('reads every game once when the set is smaller than size', async () => {
      tx.game.count.mockResolvedValue(3);
      tx.game.findFirst.mockImplementation(walkOver(gameIds(3)));

      const games = await sampleOf(10);

      expect(games.map((game) => game.id).sort()).toEqual(gameIds(3));
    });

    it('reads no game when the set is empty', async () => {
      tx.game.count.mockResolvedValue(0);

      expect(await sampleOf(10)).toEqual([]);
      expect(tx.game.findFirst).not.toHaveBeenCalled();
    });

    // PROVISIONAL (#395), as for the list: half the set is the caller's own
    // games, which has no meaning without a user behind the actor.
    it('refuses an actor kind with no user behind it rather than sampling the Public games', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await sampleOf(10).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });

  it('getGame → read, with no pre-flight count on the happy path', async () => {
    db.game.findUniqueOrThrow.mockResolvedValue({ id: 'game-1' } as Game);
    db.platformGame.findMany.mockResolvedValue([]);

    await service.getGame('game-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
    // The include is the one `GameDetailDto` documents (#1036).
    expect(db.game.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'game-1', AND: [COND] },
      include: GAME_DETAIL_INCLUDE,
    });
    // No pre-flight count: telling 404 from 403 is spent only on a refused read.
    expect(db.game.count).not.toHaveBeenCalled();
  });

  it('getGame throws NotFound when the row is absent', async () => {
    db.game.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
    db.game.count.mockResolvedValue(0);

    await expect(service.getGame('game-1')).rejects.toThrow(NotFoundException);
    // A soft-deleted game answers 404 too: no read grant reaches it (#299, #1769).
    expect(db.game.count).toHaveBeenCalledWith({ where: { id: 'game-1', deletedAt: null } });
  });

  it('getGame throws Forbidden when the row exists but is not readable', async () => {
    db.game.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
    db.game.count.mockResolvedValue(1);

    await expect(service.getGame('game-1')).rejects.toThrow(ForbiddenException);
  });

  /**
   * #1067. Listing a game's expansions at its DataGateways asks each one by
   * the game's external ID there. The links are read under the same `Game`
   * read conditions as `GET /games/:id`, so an actor never learns the links
   * of a game they can't open.
   */
  describe('readDataGatewayLinks', () => {
    it('answers a readable game’s DataGateway links', async () => {
      const links = [
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ];
      db.game.findUniqueOrThrow.mockResolvedValue({ gameSources: links } as never);

      await expect(service.readDataGatewayLinks('game-1')).resolves.toEqual(links);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
      expect(db.game.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'game-1', AND: [COND] },
        select: {
          gameSources: {
            select: { gatewayId: true, externalId: true },
            orderBy: [{ gatewayId: 'asc' }, { externalId: 'asc' }],
          },
        },
      });
    });

    it.each([
      ['404', 0, NotFoundException, t('errors.game.not_found', { id: 'game-1' })],
      ['403', 1, ForbiddenException, t('common.forbidden.view')],
    ])(
      'answers %s as GET /games/:id does: 404 for a game that doesn’t exist, 403 for one the actor may not read',
      async (_status, count, exception, message) => {
        db.game.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
        db.game.count.mockResolvedValue(count);

        const refusal = await service.readDataGatewayLinks('game-1').catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(exception);
        expect((refusal as HttpException).getResponse()).toEqual(message);
        // The read matching no row is a refusal, logged at debug (#238).
        expect(debugLog).toHaveBeenCalledWith('Fetching game with id game-1: the scoped read matched no row');
        expect(errorLog).not.toHaveBeenCalled();
      },
    );
  });

  // The read's conditions refuse an actor with no abilities, or one whose
  // condition can't be built, with 403 inside the try: the route's answer,
  // rethrown as it came and not logged as a failure (#238).
  it("readDataGatewayLinks rethrows a 403 from the read's conditions without an error log (#238)", async () => {
    const refusal = new ForbiddenException(t('common.forbidden.access'));
    abilityService.getCurrentResourceConditions.mockImplementation(() => {
      throw refusal;
    });

    await expect(service.readDataGatewayLinks('game-1')).rejects.toBe(refusal);
    expect(errorLog).not.toHaveBeenCalled();
    expect(db.game.count).not.toHaveBeenCalled();
  });

  describe('getGame, with its platform games (#791)', () => {
    it('reads them through the composer, in platform name order, and returns them on the game', async () => {
      const row = { id: 'platform-game-1', platform: { id: 'platform-1' } } as never;
      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'game-1' } as Game);
      db.platformGame.findMany.mockResolvedValue([row]);

      const game = await service.getGame('game-1');

      expect(compose).toHaveBeenCalledWith(ResourceType.PlatformGame, Action.read, { gameId: 'game-1' });
      expect(db.platformGame.findMany).toHaveBeenCalledWith({
        where: { gameId: 'game-1', AND: [COND] },
        select: PLATFORM_GAME_DETAIL_SELECT,
        orderBy: { platform: { name: 'asc' } },
      });
      expect(game).toEqual({
        id: 'game-1',
        platformGames: [row],
        expansions: [],
        baseGames: [],
        worksWith: [],
        contents: [],
        bundles: [],
      });
    });

    // A platform game's own content type is one of its overrides, so it is
    // sent wherever they are, a value or null (#1391).
    it("sends each platform game's own content type beside its other overrides (#1391)", () => {
      expect(PLATFORM_GAME_DETAIL_SELECT).toMatchObject({
        image: true,
        thumbnail: true,
        minPlayers: true,
        maxPlayers: true,
        minPlayTime: true,
        maxPlayTime: true,
        contentType: true,
      });
    });

    // Being allowed to read the game is what protects a private game's platform
    // games: `read:platform_game` reaches every one of them for a User.
    it.each([
      ['403', 1, ForbiddenException],
      ['404', 0, NotFoundException],
    ])('reads none when the game answers %s', async (_status, count, exception) => {
      db.game.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
      db.game.count.mockResolvedValue(count);

      await expect(service.getGame('game-1')).rejects.toThrow(exception);

      // The read matching no row is a refusal, logged at debug (#238).
      expect(debugLog).toHaveBeenCalledWith('Fetching game with id game-1: the scoped read matched no row');
      expect(errorLog).not.toHaveBeenCalled();
      expect(db.platformGame.findMany).not.toHaveBeenCalled();
      // Nor its add-on links (#1069), works-with links, contents or
      // bundles (#1392, #1394): they would name the games linked to a game the
      // actor was refused.
      expect(db.gameExpansion.findMany).not.toHaveBeenCalled();
      expect(db.gameSource.findMany).not.toHaveBeenCalled();
    });

    // The log line and the 404/403 mapping are written for the game read, and
    // these reads have already got past it: the platform games (#791), the
    // add-on links and platform ids (#1069), and the DataGateway links the
    // works-with links, contents and bundles are matched from (#1392, #1394).
    it.each([
      ['its platform games or platform ids', (db: MockDatabaseService) => db.platformGame.findMany],
      ['its add-on links', (db: MockDatabaseService) => db.gameExpansion.findMany],
      ['its DataGateway links', (db: MockDatabaseService) => db.gameSource.findMany],
    ])(
      'does not report a failure of a read of %s as a failure of the game read (#791, #1069, #1392)',
      async (_read, delegate) => {
        const failure = new Error('connection lost');
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        db.game.findUniqueOrThrow.mockResolvedValue({ id: 'game-1' } as Game);
        db.platformGame.findMany.mockResolvedValue([]);
        delegate(db).mockRejectedValue(failure);

        await expect(service.getGame('game-1')).rejects.toBe(failure);

        expect(errorSpy).not.toHaveBeenCalled();
        errorSpy.mockRestore();
      },
    );
  });

  /**
   * #1069. A game's expansions and, for an expansion, its base games. Each is
   * filtered to the live games the actor could open by id, in the
   * `where` of its own read: Prisma drops a deny-all condition inside an
   * `include` filter, which would name every linked game. The reads run only
   * once the game read has passed.
   */
  describe('getGame, with its expansions and base games (#1069)', () => {
    // The real composer over the mocked ability service: the live games under
    // the read ceiling. Staff read every game unconditioned, so the liveness
    // test is what keeps a soft-deleted game off their links (#1069).
    const linkedGameWhere = { deletedAt: null, AND: [COND] };

    const linkedGame = (id: string, title: string, contentType: ContentType) => ({
      id,
      title,
      thumbnail: null,
      contentType,
    });

    // Each link read is told apart by the end it starts from.
    const stubLinks = (expansions: unknown[], baseGames: unknown[]) =>
      db.gameExpansion.findMany.mockImplementation(((args: { where: Record<string, unknown> }) =>
        Promise.resolve('baseGameId' in args.where ? expansions : baseGames)) as never);

    // The game's own platform games and the linked games' platform ids are
    // told apart by their select. The game's own rows carry only the platform
    // id its links are held to (#1391).
    const stubPlatformReads = (ownPlatformIds: readonly string[], linkedRows: unknown[]) =>
      db.platformGame.findMany.mockImplementation(((args: { select: unknown }) =>
        Promise.resolve(
          args.select === PLATFORM_GAME_DETAIL_SELECT ? ownPlatformIds.map((id) => ({ platform: { id } })) : linkedRows,
        )) as never);

    const platformIdsOf = (links: readonly { gameId: string; platformIds: string[] }[]) =>
      links.map(({ gameId, platformIds }) => ({ gameId, platformIds }));

    /** Every content type that gets no add-on link (#1391). */
    const NOT_ADD_ON = Object.values(ContentType).filter((contentType) => !ADD_ON_CONTENT_TYPES.has(contentType));

    // An expansion of an expansion has links at both ends.
    beforeEach(() => {
      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'g1', contentType: ContentType.Expansion } as Game);
      stubPlatformReads([], []);
    });

    it('reads the game’s live expansions through the read ceiling, in title then id order (#1069)', async () => {
      await service.getGame('g1');

      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, { deletedAt: null });
      expect(db.gameExpansion.findMany).toHaveBeenCalledWith({
        where: { baseGameId: 'g1', expansionGame: { is: linkedGameWhere } },
        select: { expansionGame: { select: LINKED_GAME_SELECT } },
        orderBy: [{ expansionGame: { title: 'asc' } }, { expansionGameId: 'asc' }],
      });
    });

    it('reads the game’s base games the same way, from the other end of the link (#1069)', async () => {
      await service.getGame('g1');

      expect(db.gameExpansion.findMany).toHaveBeenCalledWith({
        where: { expansionGameId: 'g1', baseGame: { is: linkedGameWhere } },
        select: { baseGame: { select: LINKED_GAME_SELECT } },
        orderBy: [{ baseGame: { title: 'asc' } }, { baseGameId: 'asc' }],
      });
    });

    // One read covers the linked games at both ends of the game's links
    // (#1391). An API key with no `read:platform_game` gets empty lists, as it
    // gets no platform games (#791). The game's own platforms are listed in
    // e1's order, so e1's result shows the read's order kept, not re-sorted.
    it('reads the linked games’ platform ids in one read through the platform game ceiling, keeping its platform name order (#1069, #1391)', async () => {
      stubLinks(
        [
          { expansionGame: linkedGame('e1', 'A', ContentType.Expansion) },
          { expansionGame: linkedGame('e2', 'B', ContentType.Expansion) },
        ],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads(
        ['p2', 'p1'],
        [
          { gameId: 'e1', platformId: 'p2' },
          { gameId: 'e1', platformId: 'p1' },
          { gameId: 'b1', platformId: 'p1' },
        ],
      );

      const game = await service.getGame('g1');

      expect(compose).toHaveBeenCalledWith(ResourceType.PlatformGame, Action.read, {
        gameId: { in: ['e1', 'e2', 'b1'] },
      });
      expect(db.platformGame.findMany).toHaveBeenCalledTimes(2);
      expect(db.platformGame.findMany).toHaveBeenCalledWith({
        where: { gameId: { in: ['e1', 'e2', 'b1'] }, AND: [COND] },
        select: { gameId: true, platformId: true },
        orderBy: { platform: { name: 'asc' } },
      });
      expect(platformIdsOf(game.expansions)).toEqual([
        { gameId: 'e1', platformIds: ['p2', 'p1'] },
        { gameId: 'e2', platformIds: [] },
      ]);
      expect(platformIdsOf(game.baseGames)).toEqual([{ gameId: 'b1', platformIds: ['p1'] }]);
    });

    // An add-on link holds on the platforms both its games are on (#1391): a
    // base game on Tabletop and PC with an expansion on PC and Mac holds on
    // PC alone, and the link reads the same from either end. Each read is in
    // platform name order: Mac, PC, Tabletop.
    it('gives a link the platforms both its games are on, the same from either end (#1391)', async () => {
      stubLinks([{ expansionGame: linkedGame('e1', 'Expansion', ContentType.Expansion) }], []);
      stubPlatformReads(
        ['pc', 'tabletop'],
        [
          { gameId: 'e1', platformId: 'mac' },
          { gameId: 'e1', platformId: 'pc' },
        ],
      );

      const base = await service.getGame('g1');

      expect(platformIdsOf(base.expansions)).toEqual([{ gameId: 'e1', platformIds: ['pc'] }]);

      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'e1', contentType: ContentType.Expansion } as Game);
      stubLinks([], [{ baseGame: linkedGame('g1', 'Base', ContentType.BaseGame) }]);
      stubPlatformReads(
        ['mac', 'pc'],
        [
          { gameId: 'g1', platformId: 'pc' },
          { gameId: 'g1', platformId: 'tabletop' },
        ],
      );

      const expansion = await service.getGame('e1');

      expect(platformIdsOf(expansion.baseGames)).toEqual([{ gameId: 'g1', platformIds: ['pc'] }]);
    });

    // A DLC only on PC under a base game only on Tabletop holds on no
    // platform, and its link is still listed (#1391).
    it('lists a link that holds on no platform, with empty platformIds, at either end (#1391)', async () => {
      stubLinks(
        [{ expansionGame: linkedGame('e1', 'DLC', ContentType.DLC) }],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads(
        ['tabletop'],
        [
          { gameId: 'e1', platformId: 'pc' },
          { gameId: 'b1', platformId: 'pc' },
        ],
      );

      const game = await service.getGame('g1');

      expect(platformIdsOf(game.expansions)).toEqual([{ gameId: 'e1', platformIds: [] }]);
      expect(platformIdsOf(game.baseGames)).toEqual([{ gameId: 'b1', platformIds: [] }]);
    });

    // A manual game has no platform game, so it shares no platform with a
    // linked game that has one, whichever side is the empty one (#1391).
    it('gives empty platformIds when the game has no platform game but its linked games do (#1391)', async () => {
      stubLinks(
        [{ expansionGame: linkedGame('e1', 'A', ContentType.Expansion) }],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads(
        [],
        [
          { gameId: 'e1', platformId: 'pc' },
          { gameId: 'b1', platformId: 'pc' },
        ],
      );

      const game = await service.getGame('g1');

      expect(game.expansions[0].platformIds).toEqual([]);
      expect(game.baseGames[0].platformIds).toEqual([]);
    });

    it('gives empty platformIds when the game is on a platform but its linked games have no platform game (#1391)', async () => {
      stubLinks(
        [{ expansionGame: linkedGame('e1', 'A', ContentType.Expansion) }],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads(['pc'], []);

      const game = await service.getGame('g1');

      expect(game.expansions[0].platformIds).toEqual([]);
      expect(game.baseGames[0].platformIds).toEqual([]);
    });

    // An API key with no `read:platform_game` reads no platform game, the
    // game's own or a linked game's (#791). Every link then holds on no
    // platform the key can see, and nothing reads around the ceiling to fill
    // them in (#1391).
    it('gives every link empty platformIds when the platform game reads come back empty, reading none outside the ceiling (#1391)', async () => {
      stubLinks(
        [{ expansionGame: linkedGame('e1', 'A', ContentType.Expansion) }],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads([], []);

      const game = await service.getGame('g1');

      expect(platformIdsOf(game.expansions)).toEqual([{ gameId: 'e1', platformIds: [] }]);
      expect(platformIdsOf(game.baseGames)).toEqual([{ gameId: 'b1', platformIds: [] }]);
      const underCeiling = expect.objectContaining({ where: expect.objectContaining({ AND: [COND] }) });
      expect(db.platformGame.findMany).toHaveBeenCalledTimes(2);
      expect(db.platformGame.findMany).toHaveBeenNthCalledWith(1, underCeiling);
      expect(db.platformGame.findMany).toHaveBeenNthCalledWith(2, underCeiling);
    });

    // Only an add-on gets a link (#1391). A re-import that makes a game no
    // add-on removes its links to the base games its DataGateway names, but
    // one it no longer names stays stored, as no link records where it came
    // from (#1178). The detail lists it at neither end, as a collection row
    // does not.
    it.each(NOT_ADD_ON)(
      'lists no base game for a game whose content type is %s, reading none (#1391)',
      async (contentType) => {
        db.game.findUniqueOrThrow.mockResolvedValue({ id: 'g1', contentType } as Game);
        stubLinks([], [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }]);

        const game = await service.getGame('g1');

        expect(game.baseGames).toEqual([]);
        expect(db.gameExpansion.findMany).toHaveBeenCalledTimes(1);
        expect(db.gameExpansion.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ baseGameId: 'g1' }) }),
        );
      },
    );

    it.each(NOT_ADD_ON)(
      'lists no linked game whose content type is %s among the expansions, nor reads its platforms (#1391)',
      async (contentType) => {
        stubLinks(
          [
            { expansionGame: linkedGame('e1', 'A', ContentType.Expansion) },
            { expansionGame: linkedGame('r1', 'B', contentType) },
          ],
          [],
        );

        const game = await service.getGame('g1');

        expect(game.expansions.map(({ gameId }) => gameId)).toEqual(['e1']);
        expect(compose).toHaveBeenCalledWith(ResourceType.PlatformGame, Action.read, { gameId: { in: ['e1'] } });
      },
    );

    it('skips the platform id read when the game has no visible link (#1069, #1391)', async () => {
      await service.getGame('g1');

      expect(db.platformGame.findMany).toHaveBeenCalledTimes(1);
      expect(db.platformGame.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: PLATFORM_GAME_DETAIL_SELECT }),
      );
    });

    it('returns expansions and baseGames as links carrying the linked game and the platforms they hold on (#1069, #1391)', async () => {
      stubLinks(
        [{ expansionGame: linkedGame('e1', 'A', ContentType.Expansion) }],
        [{ baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) }],
      );
      stubPlatformReads(
        ['p1'],
        [
          { gameId: 'e1', platformId: 'p1' },
          { gameId: 'b1', platformId: 'p1' },
        ],
      );

      const game = await service.getGame('g1');

      expect(game.expansions).toEqual([
        { gameId: 'e1', isStandalone: false, game: linkedGame('e1', 'A', ContentType.Expansion), platformIds: ['p1'] },
      ]);
      expect(game.baseGames).toEqual([
        {
          gameId: 'b1',
          isStandalone: false,
          game: linkedGame('b1', 'Base', ContentType.BaseGame),
          platformIds: ['p1'],
        },
      ]);
    });

    // `isStandalone` is the add-on's, from its content type (#1391). On
    // `expansions` the add-on is the linked game; on `baseGames` it is the
    // game being read, so a base game's own content type never decides it.
    it("gives each link its add-on's isStandalone: the expansion's on expansions, the game's own on baseGames (#1391)", async () => {
      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'g1', contentType: ContentType.StandaloneExpansion } as Game);
      stubLinks(
        [
          { expansionGame: linkedGame('e1', 'A', ContentType.StandaloneExpansion) },
          { expansionGame: linkedGame('e2', 'B', ContentType.DLC) },
        ],
        [
          { baseGame: linkedGame('b1', 'Base', ContentType.BaseGame) },
          { baseGame: linkedGame('b2', 'Other base', ContentType.BaseGame) },
        ],
      );

      const game = await service.getGame('g1');

      expect(game.expansions.map(({ gameId, isStandalone }) => ({ gameId, isStandalone }))).toEqual([
        { gameId: 'e1', isStandalone: true },
        { gameId: 'e2', isStandalone: false },
      ]);
      expect(game.baseGames.map(({ gameId, isStandalone }) => ({ gameId, isStandalone }))).toEqual([
        { gameId: 'b1', isStandalone: true },
        { gameId: 'b2', isStandalone: true },
      ]);
    });
  });

  /**
   * #1392, #1394. The games a game works with, contains and belongs to,
   * worked out from the ids its DataGateway links store and those naming it.
   * Each entry has the shape of an `expansions` entry, and the linked game is
   * named only if the actor could open it.
   */
  describe('getGame, with its works-with links, contents and bundles (#1392, #1394)', () => {
    const linkedGame = (id: string, title: string, contentType: ContentType) => ({
      id,
      title,
      thumbnail: null,
      contentType,
    });

    type Lists = { bundles?: unknown[]; contents?: unknown[]; worksWith?: unknown[] };

    // Each relationship's game read is told apart by the field of the other
    // game's DataGateway link that would name this one, the key of its "named
    // by" arm: the works-with ids for works-with, the bundle ids for contents,
    // and the content ids for bundles. The DataGateway link names nothing, so
    // that arm is the read's only one; any other shape fails the test.
    type LinkRead = { where: { AND: [unknown, unknown, { gameSources: { some: { OR: [object] } } }] } };

    const stubGameLinks = ({ worksWith = [], contents = [], bundles = [] }: Lists) => {
      db.gameSource.findMany.mockResolvedValue([
        {
          gatewayId: 'gw-bgg',
          externalId: '13',
          worksWithExternalIds: [],
          contentExternalIds: [],
          bundleExternalIds: [],
        },
      ] as never);
      const byNamedByField: Record<string, unknown[]> = {
        worksWithExternalIds: worksWith,
        bundleExternalIds: contents,
        contentExternalIds: bundles,
      };
      db.game.findMany.mockImplementation(((args: LinkRead) => {
        const arms = args.where.AND[2].gameSources.some.OR;
        const fields = arms.flatMap((arm) => Object.keys(arm).filter((key) => key in byNamedByField));
        if (arms.length !== 1 || fields.length !== 1) {
          throw new Error(`unexpected game read: ${JSON.stringify(args.where)}`);
        }

        return Promise.resolve(byNamedByField[fields[0]]);
      }) as never);
    };

    // The game's own platform games and the linked games' platform ids are
    // told apart by their select, as for the add-on links.
    const stubPlatformReads = (ownPlatformIds: readonly string[], linkedRows: unknown[]) =>
      db.platformGame.findMany.mockImplementation(((args: { select: unknown }) =>
        Promise.resolve(
          args.select === PLATFORM_GAME_DETAIL_SELECT ? ownPlatformIds.map((id) => ({ platform: { id } })) : linkedRows,
        )) as never);

    beforeEach(() => {
      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'g1', contentType: ContentType.BaseGame } as Game);
      stubPlatformReads([], []);
    });

    it('returns works-with, contents and bundles, each with the platforms both games are on (#1392, #1394)', async () => {
      stubGameLinks({
        worksWith: [linkedGame('w1', 'Works with', ContentType.BaseGame)],
        contents: [linkedGame('c1', 'Contained', ContentType.Expansion)],
        bundles: [linkedGame('b1', 'Big Box', ContentType.Bundle)],
      });
      stubPlatformReads(
        ['p-tab'],
        [
          { gameId: 'w1', platformId: 'p-pc' },
          { gameId: 'w1', platformId: 'p-tab' },
          { gameId: 'c1', platformId: 'p-tab' },
          { gameId: 'b1', platformId: 'p-tab' },
        ],
      );

      const game = await service.getGame('g1');

      // Each game read is held to the live games the actor could open, the
      // ceiling the add-on links use, at the top of its own `where` (#1392).
      const linkedGameWhere = { deletedAt: null, AND: [COND] };
      const ceilings = db.game.findMany.mock.calls.map(([args]) => (args?.where?.AND as unknown[] | undefined)?.[0]);
      expect(ceilings).toEqual([linkedGameWhere, linkedGameWhere, linkedGameWhere]);

      expect(game.worksWith).toEqual([
        {
          gameId: 'w1',
          isStandalone: false,
          game: linkedGame('w1', 'Works with', ContentType.BaseGame),
          platformIds: ['p-tab'],
        },
      ]);
      expect(game.contents).toEqual([
        {
          gameId: 'c1',
          isStandalone: false,
          game: linkedGame('c1', 'Contained', ContentType.Expansion),
          platformIds: ['p-tab'],
        },
      ]);
      expect(game.bundles).toEqual([
        {
          gameId: 'b1',
          isStandalone: false,
          game: linkedGame('b1', 'Big Box', ContentType.Bundle),
          platformIds: ['p-tab'],
        },
      ]);
      // One platform id read covers every linked game, under the platform
      // game ceiling (#1391).
      expect(db.platformGame.findMany).toHaveBeenCalledTimes(2);
      expect(db.platformGame.findMany).toHaveBeenCalledWith({
        where: { gameId: { in: ['w1', 'c1', 'b1'] }, AND: [COND] },
        select: { gameId: true, platformId: true },
        orderBy: { platform: { name: 'asc' } },
      });
    });

    // A works-with link between a PC game and a tabletop game holds on no
    // platform, and is still listed, as an add-on link is (#1391, #1392).
    it('lists a link that holds on no platform, with empty platformIds (#1392)', async () => {
      stubGameLinks({ worksWith: [linkedGame('w1', 'Works with', ContentType.BaseGame)] });
      stubPlatformReads(['p-tab'], [{ gameId: 'w1', platformId: 'p-pc' }]);

      const game = await service.getGame('g1');

      expect(game.worksWith.map(({ gameId, platformIds }) => ({ gameId, platformIds }))).toEqual([
        { gameId: 'w1', platformIds: [] },
      ]);
    });

    // No platform is in view on this route, so `isStandalone` is the linked
    // game's own, from its content type, as on `expansions` (#1392).
    it("sets isStandalone from the linked game's own content type (#1392)", async () => {
      stubGameLinks({
        worksWith: [
          linkedGame('w1', 'A', ContentType.StandaloneExpansion),
          linkedGame('w2', 'B', ContentType.BaseGame),
        ],
      });

      const game = await service.getGame('g1');

      expect(game.worksWith.map(({ gameId, isStandalone }) => ({ gameId, isStandalone }))).toEqual([
        { gameId: 'w1', isStandalone: true },
        { gameId: 'w2', isStandalone: false },
      ]);
    });

    // A contents link means "this item contains that one", whatever either
    // game's content type, so no content type gates it (#1394).
    it("lists contents whatever the game's content type (#1394)", async () => {
      stubGameLinks({ contents: [linkedGame('c1', 'Contained', ContentType.BaseGame)] });

      const game = await service.getGame('g1');

      expect(game.contents.map(({ gameId }) => gameId)).toEqual(['c1']);
    });

    // A works-with link is no add-on link: the two games stay separate, even
    // beside a real add-on link of the same game (#1392).
    it('never lists a works-with game among expansions or base games (#1392)', async () => {
      db.game.findUniqueOrThrow.mockResolvedValue({ id: 'g1', contentType: ContentType.Expansion } as Game);
      db.gameExpansion.findMany.mockImplementation(((args: { where: Record<string, unknown> }) =>
        Promise.resolve(
          'baseGameId' in args.where ? [{ expansionGame: linkedGame('e1', 'Expansion', ContentType.Expansion) }] : [],
        )) as never);
      stubGameLinks({ worksWith: [linkedGame('w1', 'Works with', ContentType.Expansion)] });

      const game = await service.getGame('g1');

      expect(game.worksWith.map(({ gameId }) => gameId)).toEqual(['w1']);
      expect(game.expansions.map(({ gameId }) => gameId)).toEqual(['e1']);
      expect(game.baseGames.map(({ gameId }) => gameId)).not.toContain('w1');
    });
  });

  it('createGame does not filter by abilities and evicts the creator’s permission graph', async () => {
    db.game.create.mockResolvedValue({ id: 'game-1' } as Game);

    await service.createGame({ title: 'X' } as CreateGameDto);

    expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalled();
    expect(permissions.invalidateUser).toHaveBeenCalledWith(MOCK_ACTING_USER_ID);
  });

  it('createGame keeps the reach it was sent, owned by the caller', async () => {
    db.game.create.mockResolvedValue({ id: 'game-1' } as Game);

    await service.createGame({ title: 'X', reach: Reach.Private });

    expect(db.game.create).toHaveBeenCalledWith({
      data: { title: 'X', reach: Reach.Private, createdBy: { connect: { id: MOCK_ACTING_USER_ID } } },
    });
  });

  describe('a typed-in description', () => {
    const unsafe = 'Trade <b>wisely</b>. [Rules](javascript:alert(1))';

    it('createGame stores it as Markdown with raw HTML and unsafe links taken out', async () => {
      db.game.create.mockResolvedValue({ id: 'game-1' } as Game);

      await service.createGame({ title: 'X', description: unsafe });

      expect(db.game.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ description: 'Trade wisely. Rules' }),
      });
    });

    it('updateGame does the same', async () => {
      db.game.findFirst.mockResolvedValue(userOwned);
      db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

      await service.updateGame('game-1', { description: unsafe });

      expect(db.game.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ description: 'Trade wisely. Rules' }) }),
      );
    });

    it('updateGame still clears it with null, and leaves it alone when left out', async () => {
      db.game.findFirst.mockResolvedValue(userOwned);
      db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

      await service.updateGame('game-1', { description: null as unknown as string });
      await service.updateGame('game-1', { title: 'New' });

      expect(db.game.update.mock.calls[0][0].data.description).toBeNull();
      expect(db.game.update.mock.calls[1][0].data.description).toBeUndefined();
    });

    describe('longer than the cap', () => {
      const tooLong = new BadRequestException(
        t('errors.game.description_too_long', { max: GAME_DESCRIPTION_MAX_LENGTH }),
      );

      it('createGame refuses it, and accepts one at the cap', async () => {
        db.game.create.mockResolvedValue({ id: 'game-1' } as Game);

        await expect(
          service.createGame({ title: 'X', description: 'a'.repeat(GAME_DESCRIPTION_MAX_LENGTH + 1) }),
        ).rejects.toThrow(tooLong);
        expect(db.game.create).not.toHaveBeenCalled();

        await service.createGame({ title: 'X', description: 'a'.repeat(GAME_DESCRIPTION_MAX_LENGTH) });
        expect(db.game.create).toHaveBeenCalledTimes(1);
      });

      it('updateGame refuses it when it changes the description', async () => {
        db.game.findFirst.mockResolvedValue(userOwnedDescribed('Short'));

        await expect(
          service.updateGame('game-1', { description: 'a'.repeat(GAME_DESCRIPTION_MAX_LENGTH + 1) }),
        ).rejects.toThrow(tooLong);
        expect(db.game.update).not.toHaveBeenCalled();
      });
    });

    it('updateGame keeps the description the game already has, however long, rather than sanitizing it again', async () => {
      // An import stores what it converted, which can be longer than the cap,
      // and a client may send it back unchanged with an edit to another field.
      const stored = String.raw`\*Escaped\* ` + 'a'.repeat(GAME_DESCRIPTION_MAX_LENGTH);
      db.game.findFirst.mockResolvedValue(userOwnedDescribed(stored));
      db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

      await service.updateGame('game-1', { title: 'New', description: stored });

      expect(db.game.update.mock.calls[0][0].data).toEqual(expect.objectContaining({ title: 'New' }));
      expect(db.game.update.mock.calls[0][0].data.description).toBeUndefined();
    });
  });

  it('updateGame → update, and evicts the updater’s permission graph', async () => {
    db.game.findFirst.mockResolvedValue(userOwned);
    db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

    await service.updateGame('game-1', { title: 'New' } as CreateGameDto);

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.update);
    expect(db.game.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'game-1', AND: [COND] }) }),
    );
    expect(permissions.invalidateUser).toHaveBeenCalledWith(MOCK_ACTING_USER_ID);
  });

  it('updateGame rejects an empty patch', async () => {
    await expect(service.updateGame('game-1', {} as CreateGameDto)).rejects.toThrow(BadRequestException);
  });

  it('updateGame reads the row through the update conditions before it writes', async () => {
    db.game.findFirst.mockResolvedValue(userOwned);
    db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

    await service.updateGame('game-1', { title: 'New' });

    expect(db.game.findFirst).toHaveBeenCalledWith({
      where: { id: 'game-1', AND: [COND] },
      select: {
        description: true,
        minPlayers: true,
        maxPlayers: true,
        minPlayTime: true,
        maxPlayTime: true,
        createdBy: { select: { isServiceAccount: true } },
      },
    });
  });

  /**
   * #869. The DTO refuses a range sent whole in the wrong order, but a PATCH
   * may send one end alone, so the service holds it to the end already stored.
   */
  describe('a range given one end at a time', () => {
    const stored = {
      minPlayers: 2,
      maxPlayers: 4,
      minPlayTime: 60,
      maxPlayTime: 120,
      createdBy: { isServiceAccount: false },
    } as never;

    beforeEach(() => {
      db.game.findFirst.mockResolvedValue(stored);
      db.game.update.mockResolvedValue({ id: 'game-1' } as Game);
    });

    it.each<[string, UpdateGameDto, Record<string, unknown>]>([
      [
        'a maximum play time below the stored minimum',
        { maxPlayTime: 30 },
        { minField: 'minPlayTime', min: 60, maxField: 'maxPlayTime', max: 30 },
      ],
      [
        'a minimum play time above the stored maximum',
        { minPlayTime: 180 },
        { minField: 'minPlayTime', min: 180, maxField: 'maxPlayTime', max: 120 },
      ],
      [
        'a maximum player count below the stored minimum',
        { maxPlayers: 1 },
        { minField: 'minPlayers', min: 2, maxField: 'maxPlayers', max: 1 },
      ],
      [
        'a minimum player count above the stored maximum',
        { minPlayers: 5 },
        { minField: 'minPlayers', min: 5, maxField: 'maxPlayers', max: 4 },
      ],
    ])('refuses %s, before any write', async (_label, patch, args) => {
      const refusal = service.updateGame('game-1', patch);

      await expect(refusal).rejects.toThrow(BadRequestException);
      await expect(refusal).rejects.toMatchObject({ response: { key: 'errors.game.range_reversed', args } });
      expect(db.game.update).not.toHaveBeenCalled();
    });

    it.each<[string, UpdateGameDto]>([
      ['an end equal to the stored other end', { maxPlayTime: 60, minPlayers: 4 }],
      ['both ends moved past the stored ones, in order', { minPlayTime: 150, maxPlayTime: 180 }],
      ['the other end cleared with null', { minPlayTime: null as unknown as number, maxPlayTime: 30 }],
      ['no range at all', { title: 'New' }],
    ])('takes %s', async (_label, patch) => {
      await service.updateGame('game-1', patch);

      expect(db.game.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining(patch) }));
    });

    it('takes either end when the other is unknown', async () => {
      db.game.findFirst.mockResolvedValue(userOwned);

      await service.updateGame('game-1', { maxPlayTime: 1 });
      await service.updateGame('game-1', { minPlayers: 99 });

      expect(db.game.update).toHaveBeenCalledTimes(2);
    });
  });

  it('updateGame throws NotFound when the row is absent', async () => {
    db.game.findFirst.mockResolvedValue(null);
    db.game.count.mockResolvedValue(0);

    await expect(service.updateGame('game-1', { title: 'New' })).rejects.toThrow(NotFoundException);
    expect(db.game.count).toHaveBeenCalledWith({ where: { id: 'game-1', deletedAt: null } });
    expect(db.game.update).not.toHaveBeenCalled();
    // The 404 it raised is the route's answer, not a failure (#238).
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('updateGame throws Forbidden when the row exists but the caller may not change it', async () => {
    db.game.findFirst.mockResolvedValue(null);
    db.game.count.mockResolvedValue(1);

    await expect(service.updateGame('game-1', { title: 'New' })).rejects.toThrow(ForbiddenException);
    expect(db.game.update).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('updateGame throws Forbidden when the row leaves the conditions before the write, logged at debug (#238)', async () => {
    db.game.findFirst.mockResolvedValue(userOwned);
    db.game.update.mockRejectedValue(dependentRecordNotFound());

    await expect(service.updateGame('game-1', { reach: Reach.Private })).rejects.toThrow(
      new ForbiddenException(t('common.forbidden.update')),
    );
    expect(debugLog).toHaveBeenCalledWith('Updating game with id game-1: the scoped write matched no row');
    expect(errorLog).not.toHaveBeenCalled();
  });

  // Only a client error is a refusal: a 5xx `HttpException` is a server
  // failure, and still gets the error log (#238).
  it('updateGame logs a 5xx HttpException as a failure', async () => {
    const failure = new InternalServerErrorException();
    db.game.findFirst.mockResolvedValue(userOwned);
    db.game.update.mockResolvedValue({ id: 'game-1' } as Game);
    permissions.invalidateUser.mockRejectedValue(failure);

    await expect(service.updateGame('game-1', { title: 'New' })).rejects.toBe(failure);
    expect(errorLog).toHaveBeenCalledWith(`Error updating game with id game-1: ${failure.message}`, failure.stack);
  });

  describe('a game the service account owns', () => {
    // Only an import produces one, and re-import never rewrites reach, so
    // a server-owned game made private would stay private for good.
    it('refuses to be made private, before any write', async () => {
      db.game.findFirst.mockResolvedValue(serviceOwned);

      await expect(service.updateGame('game-1', { reach: Reach.Private })).rejects.toThrow(BadRequestException);
      expect(db.game.update).not.toHaveBeenCalled();
    });

    it('answers 403, not 400, to a caller who may not change it at all', async () => {
      // The status follows the caller's rights, not the fields they sent.
      db.game.findFirst.mockResolvedValue(null);
      db.game.count.mockResolvedValue(1);

      await expect(service.updateGame('game-1', { reach: Reach.Private })).rejects.toThrow(ForbiddenException);
    });

    it.each<[string, UpdateGameDto]>([
      ['kept Public', { reach: Reach.Public }],
      ['edited without naming a reach', { title: 'New' }],
    ])('can still be %s', async (_label, patch) => {
      db.game.findFirst.mockResolvedValue(serviceOwned);
      db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

      await service.updateGame('game-1', patch);

      expect(db.game.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining(patch) }));
    });
  });

  it.each([
    ['its creator’s game', userOwned],
    ['a game whose creator was deleted', { createdBy: null } as never],
  ])('updateGame lets %s be made private', async (_label, existing) => {
    db.game.findFirst.mockResolvedValue(existing);
    db.game.update.mockResolvedValue({ id: 'game-1' } as Game);

    await service.updateGame('game-1', { reach: Reach.Private });

    expect(db.game.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reach: Reach.Private }) }),
    );
  });

  it('deleteGame → delete (and blocks when in a collection)', async () => {
    db.game.findFirst.mockResolvedValue({ id: 'game-1' } as Game);
    db.gameCollection.count.mockResolvedValue(0);
    db.game.delete.mockResolvedValue({ id: 'game-1' } as Game);

    await service.deleteGame('game-1');

    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.delete);
    expect(db.game.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'game-1', AND: [COND] } }));
    expect(db.game.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'game-1', AND: [COND] }) }),
    );
  });

  it('deleteGame is blocked when the game is part of a collection', async () => {
    db.game.findFirst.mockResolvedValue({ id: 'game-1' } as Game);
    db.gameCollection.count.mockResolvedValue(2);

    await expect(service.deleteGame('game-1')).rejects.toThrow(
      new BadRequestException(t('errors.game.cannot_delete_in_collection')),
    );
    expect(db.game.delete).not.toHaveBeenCalled();
    // The 400 it raised is the route's answer, not a failure (#238).
    expect(errorLog).not.toHaveBeenCalled();
  });

  // Copies in other users' collections are not the caller's to see, so a
  // caller who may not delete the game hears 403 before the in-collection
  // rule can answer 400 (#1769).
  it('deleteGame answers 403, not 400, to a caller who may not delete a game in a collection (#1769)', async () => {
    db.game.findFirst.mockResolvedValue(null);
    db.game.count.mockResolvedValue(1);
    db.gameCollection.count.mockResolvedValue(2);

    await expect(service.deleteGame('game-1')).rejects.toThrow(new ForbiddenException(t('common.forbidden.delete')));
    expect(db.gameCollection.count).not.toHaveBeenCalled();
    expect(db.game.delete).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('deleteGame answers 404 for an id no game has (#1769)', async () => {
    db.game.findFirst.mockResolvedValue(null);
    db.game.count.mockResolvedValue(0);

    await expect(service.deleteGame('game-1')).rejects.toThrow(
      new NotFoundException(t('errors.game.not_found', { id: 'game-1' })),
    );
    expect(db.game.count).toHaveBeenCalledWith({ where: { id: 'game-1', deletedAt: null } });
    expect(db.gameCollection.count).not.toHaveBeenCalled();
    expect(db.game.delete).not.toHaveBeenCalled();
  });

  it('deleteGame answers 403 when the delete conditions refuse the delete, logged at debug (#238)', async () => {
    db.game.findFirst.mockResolvedValue({ id: 'game-1' } as Game);
    db.gameCollection.count.mockResolvedValue(0);
    db.game.delete.mockRejectedValue(dependentRecordNotFound());

    await expect(service.deleteGame('game-1')).rejects.toThrow(new ForbiddenException(t('common.forbidden.delete')));
    expect(debugLog).toHaveBeenCalledWith('Deleting game with id game-1: the scoped write matched no row');
    expect(errorLog).not.toHaveBeenCalled();
  });

  // A play, a play note or an event keeps its game: the database refuses the
  // delete, and no count made beforehand would cover a note staff can't read.
  it('deleteGame answers a coded 409 when other records still use the game, logged at debug (#2011)', async () => {
    db.game.findFirst.mockResolvedValue({ id: 'game-1' } as Game);
    db.gameCollection.count.mockResolvedValue(0);
    db.game.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(service.deleteGame('game-1')).rejects.toMatchObject({
      status: 409,
      code: 'GAME_IN_USE',
      message: 'errors.game.in_use',
    });
    expect(debugLog).toHaveBeenCalledWith('Deleting game with id game-1: other records still use it');
    expect(errorLog).not.toHaveBeenCalled();
  });

  // A refusal is rethrown or mapped before the error log, so only a failure
  // reaches it: logged with its message and stack, and rethrown as it came
  // (#238, #1426).
  it.each([
    {
      name: 'readDataGatewayLinks',
      fail: (failure: Error) => db.game.findUniqueOrThrow.mockRejectedValue(failure),
      run: (service: GameService) => service.readDataGatewayLinks('game-1'),
      line: 'Error fetching game with id game-1: db down',
    },
    {
      name: 'getGame',
      fail: (failure: Error) => db.game.findUniqueOrThrow.mockRejectedValue(failure),
      run: (service: GameService) => service.getGame('game-1'),
      line: 'Error fetching game with id game-1: db down',
    },
    {
      name: 'updateGame',
      fail: (failure: Error) => {
        db.game.findFirst.mockResolvedValue(userOwned);
        db.game.update.mockRejectedValue(failure);
      },
      run: (service: GameService) => service.updateGame('game-1', { title: 'New' }),
      line: 'Error updating game with id game-1: db down',
    },
    {
      name: 'deleteGame',
      fail: (failure: Error) => {
        db.game.findFirst.mockResolvedValue({ id: 'game-1' } as Game);
        db.gameCollection.count.mockResolvedValue(0);
        db.game.delete.mockRejectedValue(failure);
      },
      run: (service: GameService) => service.deleteGame('game-1'),
      line: 'Error deleting game with id game-1: db down',
    },
  ])(
    '$name still logs an unexpected failure with its message and stack, and rethrows it unchanged',
    async ({ fail, run, line }) => {
      const failure = new Error('db down');
      fail(failure);

      await expect(run(service)).rejects.toBe(failure);
      expect(errorLog).toHaveBeenCalledWith(line, failure.stack);
    },
  );
});
