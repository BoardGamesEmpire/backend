import { Action, GameType, PlatformType, Prisma, ResourceType } from '@bge/database';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, rawQueryText, unwrapTransaction } from '@bge/testing';
import type { HttpException } from '@nestjs/common';
import { HttpStatus, Logger } from '@nestjs/common';
import { PRODUCT_DETAIL_SELECT, PRODUCT_VERSION_SELECT } from './product-detail.select';
import { ProductService } from './product.service';

const COND = { id: 'sentinel-condition' };

const SHOWABLE = {
  deletedAt: null,
  OR: [{ parentId: null }, { parent: { is: { deletedAt: null } } }],
};

const dependentRecordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('Record to fetch not found', { code: 'P2025', clientVersion: 'test' });

const PLATFORM = { id: 'platform-1', name: 'Tabletop', abbreviation: null, platformType: PlatformType.Tabletop };

const row = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'product-1',
    parentId: null,
    gameType: null,
    platform: null,
    parent: null,
    languages: [],
    publishers: [],
    designers: [],
    artists: [],
    ...overrides,
  }) as never;

const game = (id: string) => ({ id, title: id, thumbnail: null, contentType: 'BaseGame', gameType: null }) as never;

describe('ProductService', () => {
  let service: ProductService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let errorLog: jest.SpyInstance;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser'>>;

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);
    abilityService.getActingUserId.mockReturnValue('user-1');
    permissions = { invalidateUser: jest.fn().mockResolvedValue(undefined) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        ProductService,
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(ProductService);
    db.product.findUniqueOrThrow.mockResolvedValue(row());
    db.product.findMany.mockResolvedValue([]);
    db.productGame.findMany.mockResolvedValue([]);
    db.game.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads a live product, and no version of a deleted one, under the read ceiling (#1571)', async () => {
    await service.getProduct('product-1');

    expect(db.product.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'product-1', ...SHOWABLE, AND: [COND] },
      select: PRODUCT_DETAIL_SELECT,
    });
    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Product, Action.read);
    expect(db.product.count).not.toHaveBeenCalled();
  });

  it.each([
    ['no showable product has the id', 0, HttpStatus.NOT_FOUND, { code: 'PRODUCT_NOT_FOUND' }],
    ['one does, which the actor may not read', 1, HttpStatus.FORBIDDEN, { message: 'common.forbidden.view' }],
  ] as const)('answers a refused read when %s (#1571)', async (_case, rows, status, body) => {
    db.product.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
    db.product.count.mockResolvedValue(rows);

    const error = (await service.getProduct('product-1').catch((thrown: unknown) => thrown)) as HttpException;

    expect(error.getStatus()).toBe(status);
    expect(error.getResponse()).toMatchObject(body);
    expect(db.product.count).toHaveBeenCalledWith({ where: { id: 'product-1', ...SHOWABLE } });

    // A refusal the route is specified to give is not a failure, and nothing
    // else is read for a product the actor may not read.
    expect(errorLog).not.toHaveBeenCalled();
    expect(db.product.findMany).not.toHaveBeenCalled();
    expect(db.productGame.findMany).not.toHaveBeenCalled();
  });

  it('logs and rethrows a read that failed for another reason (#1571)', async () => {
    const failure = new Error('connection reset');
    db.product.findUniqueOrThrow.mockRejectedValue(failure);

    await expect(service.getProduct('product-1')).rejects.toBe(failure);
    expect(errorLog).toHaveBeenCalled();
    expect(db.product.count).not.toHaveBeenCalled();
  });

  it('lists the live versions the actor may read, by publish year with unknown years last (#1571)', async () => {
    db.product.findMany.mockResolvedValue([
      { id: 'version-1', languages: [{ languageTag: { tag: 'de', name: 'German', nativeName: 'Deutsch' } }] } as never,
    ]);

    const product = await service.getProduct('product-1');

    expect(db.product.findMany).toHaveBeenCalledWith({
      where: { parentId: 'product-1', deletedAt: null, AND: [COND] },
      select: PRODUCT_VERSION_SELECT,
      orderBy: [{ publishYear: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });
    expect(product.versions).toEqual([
      { id: 'version-1', languages: [{ tag: 'de', name: 'German', nativeName: 'Deutsch' }] },
    ]);
  });

  it('shows a version its parent’s platform, game type and links, and lists it no versions (#1571)', async () => {
    db.product.findUniqueOrThrow.mockResolvedValue(
      row({
        id: 'version-1',
        parentId: 'product-1',
        parent: { gameType: GameType.TabletopRolePlayingGame, platform: PLATFORM },
      }),
    );

    const product = await service.getProduct('version-1');

    expect(product).toMatchObject({
      id: 'version-1',
      gameType: GameType.TabletopRolePlayingGame,
      platform: PLATFORM,
      versions: [],
    });
    expect(product).not.toHaveProperty('parent');
    expect(db.productGame.findMany).toHaveBeenCalledWith({
      where: { productId: 'product-1' },
      select: { gameId: true, role: true },
    });
    expect(db.product.findMany).not.toHaveBeenCalled();
  });

  it('reads no games for a product that is linked to none (#1571)', async () => {
    const product = await service.getProduct('product-1');

    expect(product.games).toEqual([]);
    expect(db.productGame.findMany).toHaveBeenCalled();
    expect(db.game.findMany).not.toHaveBeenCalled();
  });

  // The games are a top-level read, where the CASL extension applies an empty
  // grant's deny-all; nested in the links' read, Prisma would drop it.
  it('reads the linked games under the Game read ceiling and leaves out a link whose game it doesn’t answer (#1571)', async () => {
    db.productGame.findMany.mockResolvedValue([
      { gameId: 'hidden', role: 'Plays' },
      { gameId: 'b', role: 'Adds' },
      { gameId: 'a', role: 'Supports' },
    ] as never);
    db.game.findMany.mockResolvedValue([game('a'), game('b')]);

    const product = await service.getProduct('product-1');

    expect(db.game.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['hidden', 'b', 'a'] }, deletedAt: null, AND: [COND] },
      select: { id: true, title: true, thumbnail: true, contentType: true, gameType: true },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
    expect(product.games).toEqual([
      { role: 'Supports', game: game('a') },
      { role: 'Adds', game: game('b') },
    ]);
  });

  describe('create (#1577)', () => {
    const dto = (overrides: Record<string, unknown> = {}) => ({
      title: 'Dice tower',
      clientRequestId: 'key-1',
      ...overrides,
    });

    beforeEach(() => {
      unwrapTransaction(db);
      db.product.findUnique.mockResolvedValue(null);
      db.platform.findUniqueOrThrow.mockResolvedValue({ id: 'platform-1' } as never);
      db.product.create.mockResolvedValue({ id: 'product-1' } as never);
    });

    it('makes a Private product of kind Other for the acting user, under the key, and evicts their permissions', async () => {
      await service.create(dto());

      expect(db.product.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          clientRequestId: 'key-1',
          createdById: 'user-1',
          kind: 'Other',
          platformId: 'platform-1',
          reach: 'Private',
          title: 'Dice tower',
        }),
      });
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
    });

    // The retry's answer is the original's, so nothing the create checks runs.
    it('answers a replay without checking, writing or evicting anything', async () => {
      db.product.findUnique.mockResolvedValue({ id: 'product-1' } as never);

      await service.create(dto({ description: 'd'.repeat(20_001), games: [{ gameId: 'gone', role: 'Plays' }] }));

      expect(db.product.findUnique).toHaveBeenCalledWith({
        where: { createdById_clientRequestId: { createdById: 'user-1', clientRequestId: 'key-1' } },
        select: { id: true },
      });
      expect(db.game.findMany).not.toHaveBeenCalled();
      expect(db.product.create).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('checks every linked game with one composed Game read, and refuses the first it doesn’t answer', async () => {
      db.game.findMany.mockResolvedValue([{ id: 'a' }] as never);

      await expect(
        service.create(
          dto({
            games: [
              { gameId: 'a', role: 'Plays' },
              { gameId: 'b', role: 'Adds' },
              { gameId: 'c', role: 'Adds' },
            ],
          }),
        ),
      ).rejects.toMatchObject({ code: 'PRODUCT_GAME_NOT_FOUND', response: expect.anything() });

      expect(db.game.findMany).toHaveBeenCalledTimes(1);
      expect(db.game.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['a', 'b', 'c'] }, deletedAt: null, AND: [COND] },
        select: { id: true },
      });
      expect(db.product.create).not.toHaveBeenCalled();
    });

    it('refuses a description over the cap before writing', async () => {
      await expect(service.create(dto({ description: 'd'.repeat(20_001) }))).rejects.toMatchObject({
        code: 'PRODUCT_DESCRIPTION_TOO_LONG',
      });
      expect(db.product.create).not.toHaveBeenCalled();
    });
  });

  // Both read the product under the action's own conditions before they write,
  // so a refusal names what the actor tried (#1577).
  describe('update and delete (#1577)', () => {
    beforeEach(() => {
      unwrapTransaction(db);
      // The row `lockLiveProduct` reads, and the users it stamps.
      db.product.findUnique.mockResolvedValue({
        createdById: 'user-1',
        deletedAt: null,
        id: 'product-1',
        kind: 'Book',
        parentId: null,
        platformId: null,
        reach: 'Private',
        updatedById: null,
      } as never);
      db.product.update.mockResolvedValue({ id: 'product-1' } as never);
      db.product.updateMany.mockResolvedValue({ count: 1 });
    });

    it('refuses an empty patch before reading anything', async () => {
      await expect(service.update('product-1', {})).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });

      expect(db.product.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it.each([
      ['update', Action.update, () => service.update('product-1', { title: 'renamed' })],
      ['delete', Action.delete, () => service.delete('product-1')],
    ] as const)('refuses a %s the actor may not make, and writes nothing', async (verb, action, write) => {
      db.product.findUniqueOrThrow.mockRejectedValue(dependentRecordNotFound());
      db.product.count.mockResolvedValue(1);

      const error = (await write().catch((thrown: unknown) => thrown)) as HttpException;

      expect(error.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(error.getResponse()).toMatchObject({ message: `common.forbidden.${verb}` });
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Product, action);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    // An import may have stored one longer than the cap.
    it('leaves a description sent back unchanged as it is', async () => {
      const description = 'd'.repeat(20_001);
      db.product.findUniqueOrThrow.mockResolvedValue(row({ description }));

      await service.update('product-1', { description, title: 'renamed' });

      expect(db.product.update).toHaveBeenCalledWith({
        where: { id: 'product-1' },
        data: expect.objectContaining({ description: undefined, title: 'renamed', updatedById: 'user-1' }),
      });
    });

    it('tombstones the live rows among the product and its versions', async () => {
      await service.delete('product-1');

      expect(db.product.updateMany).toHaveBeenCalledWith({
        where: { OR: [{ id: 'product-1' }, { parentId: 'product-1' }], deletedAt: null },
        data: { deletedAt: expect.any(Date), updatedById: 'user-1' },
      });
    });
  });

  describe('links to games (#1577)', () => {
    beforeEach(() => {
      unwrapTransaction(db);
      db.product.findUnique.mockResolvedValue({
        createdById: 'user-1',
        deletedAt: null,
        id: 'product-1',
        kind: 'Book',
        parentId: null,
        platformId: 'platform-1',
        reach: 'Private',
        updatedById: null,
      } as never);
      // The raw read that locks the live games a link names.
      db.$queryRaw.mockResolvedValue([{ id: 'game-1' }] as never);
      db.game.findMany.mockResolvedValue([]);
      db.productGame.upsert.mockResolvedValue({} as never);
      db.productGame.deleteMany.mockResolvedValue({ count: 0 });
    });

    it('refuses a new link to a game the actor can’t read', async () => {
      db.productGame.findUnique.mockResolvedValue(null);

      await expect(service.setGameLink('product-1', 'game-1', 'Adds')).rejects.toMatchObject({
        code: 'PRODUCT_GAME_NOT_FOUND',
      });
      expect(db.productGame.upsert).not.toHaveBeenCalled();
    });

    it('changes the role of a link that stands without reading its game', async () => {
      db.productGame.findUnique.mockResolvedValue({ gameId: 'game-1' } as never);

      await service.setGameLink('product-1', 'game-1', 'Supports');

      // The answer's own read of the linked games is the only one, and it has no links.
      expect(db.game.findMany).not.toHaveBeenCalled();
      expect(db.productGame.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { role: 'Supports' } }));
    });

    // A second lock could take a user's row after the product's, out of the
    // order that keeps a write from deadlocking with an account deletion.
    it('locks the product once for a new link', async () => {
      db.productGame.findUnique.mockResolvedValue(null);
      db.game.findMany.mockResolvedValue([{ id: 'game-1' }] as never);

      await service.setGameLink('product-1', 'game-1', 'Adds');

      const locks = db.$queryRaw.mock.calls.filter(([query]) => rawQueryText(query).includes('FOR UPDATE'));
      expect(locks).toHaveLength(1);
      expect(db.productGame.upsert).toHaveBeenCalled();
    });

    it('answers PRODUCT_GAME_NOT_FOUND when there was no link to remove', async () => {
      await expect(service.removeGameLink('product-1', 'game-1')).rejects.toMatchObject({
        code: 'PRODUCT_GAME_NOT_FOUND',
      });
    });
  });
});
