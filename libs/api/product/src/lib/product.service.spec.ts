import { Action, GameType, PlatformType, Prisma, ResourceType } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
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

  beforeEach(async () => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);

    const ctx = await createTestingModuleWithDb({
      providers: [ProductService, ScopeComposer, { provide: AbilityService, useValue: abilityService }],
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
});
