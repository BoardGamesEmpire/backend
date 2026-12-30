import { ProductGameRole } from '@bge/database';
import { addMissingProductGameLinks } from '@bge/product';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { ProductGameLinkService } from './product-game-link.service';

jest.mock('@bge/product', () => ({ addMissingProductGameLinks: jest.fn() }));

const addLinks = addMissingProductGameLinks as jest.MockedFunction<typeof addMissingProductGameLinks>;

/**
 * Which games a product's import adds (#1576). The links themselves, and the
 * two sides meeting, run against Postgres in api-e2e.
 */
describe('ProductGameLinkService (#1576)', () => {
  let service: ProductGameLinkService;
  let db: MockDatabaseService;

  const { Plays, Adds, Supports, Component } = ProductGameRole;

  const catalogHolds = (...games: { deleted?: boolean; externalId: string; gameId: string }[]) =>
    db.gameSource.findMany.mockResolvedValue(
      games.map(({ externalId, gameId, deleted }) => ({
        externalId,
        gameId,
        game: { deletedAt: deleted ? new Date() : null },
      })) as never,
    );

  const onPlatform = (platformId: string | null) => db.product.findUnique.mockResolvedValue({ platformId } as never);

  const linkProduct = (links: [string, ProductGameRole][]) =>
    service.linkProduct({
      gatewayId: 'gw',
      productId: 'product-1',
      links: links.map(([externalId, role]) => ({ externalId, role })),
    });

  beforeEach(async () => {
    const { module, db: mockDb } = await createTestingModuleWithDb({ providers: [ProductGameLinkService] });

    service = module.get(ProductGameLinkService);
    db = mockDb;
    db.$transaction.mockImplementation((work: unknown) => (work as (tx: unknown) => Promise<unknown>)(db));
    addLinks.mockResolvedValue([]);
    onPlatform('tabletop');
    catalogHolds();
  });

  afterEach(() => jest.clearAllMocks());

  it('adds every Plays and Adds game the catalog lacks, in the order sent', async () => {
    catalogHolds({ externalId: 'b', gameId: 'game-b' });

    await expect(
      linkProduct([
        ['c', Adds],
        ['b', Plays],
        ['a', Plays],
      ]),
    ).resolves.toEqual({ gamesToAdd: ['c', 'a'] });
  });

  it('adds the first Supports game when the catalog has none of them', async () => {
    await expect(
      linkProduct([
        ['x', Supports],
        ['y', Supports],
        ['z', Component],
      ]),
    ).resolves.toEqual({ gamesToAdd: ['x'] });
  });

  it('adds no Supports game when the catalog has one', async () => {
    catalogHolds({ externalId: 'y', gameId: 'game-y' });

    await expect(
      linkProduct([
        ['x', Supports],
        ['y', Supports],
        ['p', Plays],
      ]),
    ).resolves.toEqual({ gamesToAdd: ['p'] });
  });

  // Importing it again wouldn't restore a deleted game, so no job is added for it.
  it('counts a deleted game as one the catalog has no live copy of, and adds no job for it', async () => {
    catalogHolds({ externalId: 'x', gameId: 'game-x', deleted: true });

    await expect(
      linkProduct([
        ['x', Supports],
        ['y', Supports],
      ]),
    ).resolves.toEqual({ gamesToAdd: ['y'] });
    expect(addLinks).not.toHaveBeenCalled();
  });

  it('links the games the catalog holds, with their roles, in the order sent', async () => {
    catalogHolds({ externalId: 'a', gameId: 'game-a' }, { externalId: 'b', gameId: 'game-b' });

    await linkProduct([
      ['b', Adds],
      ['a', Plays],
      ['c', Plays],
    ]);

    expect(db.gameSource.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { gatewayId: 'gw', externalId: { in: ['b', 'a', 'c'] } } }),
    );
    expect(addLinks).toHaveBeenCalledWith(db, 'product-1', [
      { gameId: 'game-b', role: Adds },
      { gameId: 'game-a', role: Plays },
    ]);
  });

  // A product with no platform takes no Plays link, so its game would come in
  // for nothing.
  it('neither links nor adds a Plays game for a product with no platform', async () => {
    onPlatform(null);
    catalogHolds({ externalId: 'a', gameId: 'game-a' }, { externalId: 'c', gameId: 'game-c' });

    await expect(
      linkProduct([
        ['a', Plays],
        ['b', Plays],
        ['c', Adds],
        ['d', Adds],
        ['e', Supports],
      ]),
    ).resolves.toEqual({ gamesToAdd: ['d', 'e'] });
    expect(addLinks).toHaveBeenCalledWith(db, 'product-1', [{ gameId: 'game-c', role: Adds }]);
  });

  it('reads nothing for a product linked to no game', async () => {
    await expect(linkProduct([])).resolves.toEqual({ gamesToAdd: [] });

    expect(db.gameSource.findMany).not.toHaveBeenCalled();
    expect(addLinks).not.toHaveBeenCalled();
  });
});
