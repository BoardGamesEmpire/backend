import { ADD_ON_CONTENT_TYPES, ContentType, Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import type { LinkBaseGamesInput } from './base-game-link.service';
import { BaseGameLinkService } from './base-game-link.service';

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

/**
 * #971. Every import links its game to the base games its DataGateway names
 * that are in the game catalog, and links the games already in the catalog
 * that name it as their base game. A game that needs a base game and finds
 * none reports the first one named, for the import to add to its batch.
 */
describe('BaseGameLinkService', () => {
  let service: BaseGameLinkService;
  let db: MockDatabaseService;

  const GATEWAY_ID = 'gw-bgg';

  /** DataGateway links by external id, as the game catalog holds them. */
  let catalog: Record<string, { contentType?: ContentType; gameId: string }>;
  /** DataGateway links whose stored base game ids name another game. */
  let addOns: { baseExternalIds: string[]; contentType: ContentType; externalId?: string; gameId: string }[];

  beforeEach(async () => {
    const { module, db: mockDb } = await createTestingModuleWithDb({ providers: [BaseGameLinkService] });
    service = module.get(BaseGameLinkService);
    db = mockDb;

    catalog = {};
    addOns = [];

    db.gameSource.findMany.mockImplementation((async (args: Prisma.GameSourceFindManyArgs) => {
      const where = args.where ?? {};
      const externalIds = (where.externalId as { in?: string[] } | undefined)?.in;
      const excluded = (where.gameId as { not?: string } | undefined)?.not;
      const addOnTypes = (where.game as { is?: { contentType?: { in?: ContentType[] } } } | undefined)?.is?.contentType
        ?.in;
      if (externalIds && addOnTypes) {
        return addOns.filter(
          ({ contentType, externalId, gameId }) =>
            externalId !== undefined &&
            externalIds.includes(externalId) &&
            gameId !== excluded &&
            addOnTypes.includes(contentType),
        );
      }

      if (externalIds) {
        return externalIds
          .filter((externalId) => catalog[externalId])
          .map((externalId) => ({ externalId, gameId: catalog[externalId].gameId }));
      }

      const named = (where.baseExternalIds as { has?: string } | undefined)?.has;
      if (named) {
        return addOns
          .filter(
            (addOn) =>
              addOn.baseExternalIds.includes(named) &&
              addOn.gameId !== excluded &&
              (addOnTypes === undefined || addOnTypes.includes(addOn.contentType)),
          )
          .map((addOn) => ({ gameId: addOn.gameId }));
      }

      return [];
    }) as never);
    db.gameExpansion.upsert.mockResolvedValue({} as never);
  });

  afterEach(() => jest.clearAllMocks());

  const input = (overrides: Partial<LinkBaseGamesInput> = {}): LinkBaseGamesInput => ({
    gameId: 'game-expansion',
    gatewayId: GATEWAY_ID,
    externalId: '926',
    contentType: ContentType.Expansion,
    baseExternalIds: [],
    ...overrides,
  });

  /** The (base game, add-on) pairs linked, in call order. */
  const linkedPairs = () =>
    db.gameExpansion.upsert.mock.calls.map(([args]) => {
      const { baseGameId, expansionGameId } = args.where.baseGameId_expansionGameId as {
        baseGameId: string;
        expansionGameId: string;
      };
      return [baseGameId, expansionGameId];
    });

  it('links the game to every named base game in the game catalog', async () => {
    catalog = { '13': { gameId: 'game-catan' }, '143065': { gameId: 'game-tribes' } };

    const result = await service.link(input({ contentType: ContentType.DLC, baseExternalIds: ['13', '143065'] }));

    expect(result).toEqual({ baseGameIds: ['game-catan', 'game-tribes'], isExpansion: true });
    expect(linkedPairs()).toEqual([
      ['game-catan', 'game-expansion'],
      ['game-tribes', 'game-expansion'],
    ]);
    // The link has no kind of its own: the add-on's content type is its kind,
    // so the write names the pair and nothing else (#1391).
    expect(db.gameExpansion.upsert).toHaveBeenCalledWith({
      where: { baseGameId_expansionGameId: { baseGameId: 'game-catan', expansionGameId: 'game-expansion' } },
      create: { baseGameId: 'game-catan', expansionGameId: 'game-expansion' },
      update: {},
    });
  });

  it('looks the named base games up on the same DataGateway only', async () => {
    await service.link(input({ baseExternalIds: ['13'] }));

    expect(db.gameSource.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { gatewayId: GATEWAY_ID, externalId: { in: ['13'] } } }),
    );
  });

  const ADDS_BASE_GAME: readonly ContentType[] = [ContentType.Expansion, ContentType.DLC, ContentType.Mod];

  it.each(ADDS_BASE_GAME)(
    'adds the first named base game when none is in the game catalog, for content type %s',
    async (contentType) => {
      const result = await service.link(input({ contentType, baseExternalIds: ['13', '143065'] }));

      expect(result).toEqual({ baseGameIds: [], baseGameToAdd: '13', isExpansion: true });
      expect(db.gameExpansion.upsert).not.toHaveBeenCalled();
    },
  );

  // Every content type but the three above, so a content type added later
  // adds no base game until someone decides it should (#1391).
  it.each(Object.values(ContentType).filter((contentType) => !ADDS_BASE_GAME.includes(contentType)))(
    'only links, never adds, for content type %s',
    async (contentType) => {
      const result = await service.link(input({ contentType, baseExternalIds: ['13'] }));

      expect(result.baseGameToAdd).toBeUndefined();
    },
  );

  // An expansion to the import's events, notifications and game watches is
  // an add-on with a base game; a version of its original is not (#971).
  it.each(Object.values(ContentType).filter((contentType) => !ADD_ON_CONTENT_TYPES.has(contentType)))(
    'writes no add-on link for a %s that names its original (#1391)',
    async (contentType) => {
      catalog = { '13': { gameId: 'game-catan' } };

      const result = await service.link(input({ contentType, baseExternalIds: ['13'] }));

      expect(result).toEqual({ baseGameIds: [], isExpansion: false });
      expect(db.gameExpansion.upsert).not.toHaveBeenCalled();
    },
  );

  // A DLC re-imported as a bundle keeps no add-on link its DataGateway's data
  // made while it was a DLC. Only an add-on gets one (#1391).
  it('removes the links to its named base games from a game re-imported as no add-on (#1391)', async () => {
    catalog = { '13': { gameId: 'game-catan' }, '143065': { gameId: 'game-tribes' } };

    await service.link(input({ contentType: ContentType.Bundle, baseExternalIds: ['13', '143065', '404'] }));

    expect(db.gameExpansion.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.gameExpansion.deleteMany).toHaveBeenCalledWith({
      where: { expansionGameId: 'game-expansion', baseGameId: { in: ['game-catan', 'game-tribes'] } },
    });
  });

  // Nothing records which DataGateway made a link (#1178), so a link to a
  // base game this DataGateway doesn't name may be another's and stays.
  it('removes nothing from a game of no add-on content type whose named base games are not in the game catalog (#1391)', async () => {
    await service.link(input({ contentType: ContentType.Remaster, baseExternalIds: ['13'] }));

    expect(db.gameExpansion.deleteMany).not.toHaveBeenCalled();
  });

  it('never removes a link from an add-on (#1391)', async () => {
    catalog = { '13': { gameId: 'game-catan' } };

    await service.link(input({ contentType: ContentType.DLC, baseExternalIds: ['13'] }));

    expect(db.gameExpansion.deleteMany).not.toHaveBeenCalled();
  });

  // A bundle names no base game, but it is one for the add-ons that name it (#1391).
  it('still links the add-ons that name an imported bundle (#1391)', async () => {
    addOns = [{ gameId: 'game-seafarers', baseExternalIds: ['13'], contentType: ContentType.Expansion }];

    await service.link(input({ gameId: 'game-bundle', externalId: '13', contentType: ContentType.Bundle }));

    expect(linkedPairs()).toEqual([['game-bundle', 'game-seafarers']]);
  });

  it('counts a standalone expansion linked to its base game as an expansion', async () => {
    catalog = { '13': { gameId: 'game-catan' } };

    const result = await service.link(input({ contentType: ContentType.StandaloneExpansion, baseExternalIds: ['13'] }));

    expect(result).toEqual({ baseGameIds: ['game-catan'], isExpansion: true });
  });

  it('does not count an add-on as an expansion while it has no base game and adds none', async () => {
    const result = await service.link(input({ contentType: ContentType.StandaloneExpansion, baseExternalIds: ['13'] }));

    expect(result).toEqual({ baseGameIds: [], isExpansion: false });
  });

  it('adds nothing when at least one named base game is present', async () => {
    catalog = { '143065': { gameId: 'game-tribes' } };

    const result = await service.link(input({ baseExternalIds: ['13', '143065'] }));

    expect(result).toEqual({ baseGameIds: ['game-tribes'], isExpansion: true });
  });

  it('links games already in the game catalog that name this game as their base game', async () => {
    addOns = [
      { gameId: 'game-seafarers', baseExternalIds: ['13'], contentType: ContentType.Expansion },
      { gameId: 'game-catan-mod', baseExternalIds: ['13', '99'], contentType: ContentType.Mod },
      { gameId: 'game-unrelated', baseExternalIds: ['99'], contentType: ContentType.Expansion },
      // A remake, remaster, port, expanded edition or bundle names its original
      // on its DataGateway link, but is no add-on (#1391).
      { gameId: 'game-catan-remaster', baseExternalIds: ['13'], contentType: ContentType.Remaster },
    ];

    await service.link(input({ gameId: 'game-catan', externalId: '13', contentType: ContentType.BaseGame }));

    expect(db.gameSource.findMany).toHaveBeenCalledWith({
      where: {
        gatewayId: GATEWAY_ID,
        baseExternalIds: { has: '13' },
        gameId: { not: 'game-catan' },
        game: { is: { contentType: { in: [...ADD_ON_CONTENT_TYPES] } } },
      },
      select: { gameId: true },
    });
    expect(linkedPairs()).toEqual([
      ['game-catan', 'game-seafarers'],
      ['game-catan', 'game-catan-mod'],
    ]);
    // The add-on's content type stays on the add-on; the link names the pair alone (#1391).
    expect(db.gameExpansion.upsert).toHaveBeenCalledWith({
      where: { baseGameId_expansionGameId: { baseGameId: 'game-catan', expansionGameId: 'game-catan-mod' } },
      create: { baseGameId: 'game-catan', expansionGameId: 'game-catan-mod' },
      update: {},
    });
  });

  it('falls back to every requested game it was chosen with when the DataGateway names no base game (#122)', async () => {
    catalog = { '13': { gameId: 'game-catan' }, '822': { gameId: 'game-carcassonne' } };

    const result = await service.link(input({ baseExternalIds: [], fallbackBaseExternalIds: ['13', '822', '404'] }));

    expect(result).toEqual({ baseGameIds: ['game-catan', 'game-carcassonne'], isExpansion: true });
    expect(linkedPairs()).toEqual([
      ['game-catan', 'game-expansion'],
      ['game-carcassonne', 'game-expansion'],
    ]);
  });

  // The other half: the expansion can be stored before a game it was chosen with (#122).
  it('links expansions to the requested games that chose them, both in the game catalog, when they name no base game', async () => {
    const contentType = ContentType.Expansion;
    catalog = { '13': { gameId: 'game-catan' }, '822': { gameId: 'game-carcassonne' } };
    addOns = [
      { gameId: 'game-names-none', externalId: '1', baseExternalIds: [], contentType },
      { gameId: 'game-names-itself', externalId: '2', baseExternalIds: ['2'], contentType },
      { gameId: 'game-names-another', externalId: '3', baseExternalIds: ['99'], contentType },
      { gameId: 'game-no-add-on', externalId: '4', baseExternalIds: [], contentType: ContentType.BaseGame },
      { gameId: 'game-not-chosen', externalId: '5', baseExternalIds: [], contentType },
    ];

    const links = await service.linkChosen({
      baseExternalIds: ['13', '822', '404'],
      expansionExternalIds: ['1', '2', '3', '4'],
      gatewayId: GATEWAY_ID,
    });

    expect(links.map(({ baseGameId, expansionGameId }) => [baseGameId, expansionGameId])).toEqual(linkedPairs());
    expect(linkedPairs()).toEqual([
      ['game-catan', 'game-names-none'],
      ['game-catan', 'game-names-itself'],
      ['game-carcassonne', 'game-names-none'],
      ['game-carcassonne', 'game-names-itself'],
    ]);
  });

  it('never links a chosen expansion to itself', async () => {
    catalog = { '1': { gameId: 'game-1' } };
    addOns = [{ gameId: 'game-1', externalId: '1', baseExternalIds: [], contentType: ContentType.Expansion }];

    await service.linkChosen({ baseExternalIds: ['1'], expansionExternalIds: ['1'], gatewayId: GATEWAY_ID });

    expect(db.gameExpansion.upsert).not.toHaveBeenCalled();
  });

  it('ignores the fallback when the DataGateway names other base games', async () => {
    catalog = { '13': { gameId: 'game-catan' }, '143065': { gameId: 'game-tribes' } };

    const result = await service.link(input({ baseExternalIds: ['143065'], fallbackBaseExternalIds: ['13'] }));

    expect(result).toEqual({ baseGameIds: ['game-tribes'], isExpansion: true });
    expect(db.gameSource.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { gatewayId: GATEWAY_ID, externalId: { in: ['143065'] } } }),
    );
  });

  // The requested game that chose it links the two when it is stored, so which
  // of them comes first doesn't change what the expansion is announced as.
  it('counts an add-on as an expansion before the requested game that chose it is stored, and never adds that game (#122)', async () => {
    const result = await service.link(input({ baseExternalIds: [], fallbackBaseExternalIds: ['13'] }));

    expect(result).toEqual({ baseGameIds: [], isExpansion: true });
  });

  it('does not count a chosen game of another content type as an expansion', async () => {
    const result = await service.link(
      input({ contentType: ContentType.BaseGame, baseExternalIds: [], fallbackBaseExternalIds: ['13'] }),
    );

    expect(result).toEqual({ baseGameIds: [], isExpansion: false });
  });

  // A game moved off the add-on content types can keep a link its DataGateway
  // doesn't name (#1391), and is no expansion for it.
  it('answers the base games an add-on is linked to, whichever import linked them (#2069)', async () => {
    db.gameExpansion.findMany.mockResolvedValue([{ baseGameId: 'game-catan' }, { baseGameId: 'game-tribes' }] as never);

    await expect(service.baseGamesOf('game-expansion')).resolves.toEqual(['game-catan', 'game-tribes']);

    expect(db.gameExpansion.findMany).toHaveBeenCalledWith({
      where: {
        expansionGameId: 'game-expansion',
        expansionGame: { is: { contentType: { in: [...ADD_ON_CONTENT_TYPES] } } },
      },
      select: { baseGameId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  });

  it('never links a game to itself, though its DataGateway lists it as its own base game', async () => {
    catalog = { '926': { gameId: 'game-expansion' } };
    addOns = [{ gameId: 'game-expansion', baseExternalIds: ['926'], contentType: ContentType.Expansion }];

    const result = await service.link(input({ externalId: '926', baseExternalIds: ['926'] }));

    expect(result).toEqual({ baseGameIds: [], isExpansion: false });
    expect(db.gameExpansion.upsert).not.toHaveBeenCalled();
  });

  it('treats a link another import made first as linked', async () => {
    catalog = { '13': { gameId: 'game-catan' } };
    db.gameExpansion.upsert.mockRejectedValue(uniqueViolation());

    await expect(service.link(input({ baseExternalIds: ['13'] }))).resolves.toEqual({
      baseGameIds: ['game-catan'],
      isExpansion: true,
    });
  });

  it('looks for its base games and its add-ons at the same time', async () => {
    const lookups = db.gameSource.findMany.getMockImplementation();
    const held: (() => void)[] = [];
    db.gameSource.findMany.mockImplementation((async (args: Prisma.GameSourceFindManyArgs) => {
      await new Promise<void>((resolve) => held.push(resolve));
      return lookups?.(args as never);
    }) as never);

    const linking = service.link(input({ baseExternalIds: ['13'] }));

    // Both lookups are in flight before either answers.
    expect(held).toHaveLength(2);
    held.forEach((release) => release());
    await linking;
  });

  it('rethrows a link failure that is not a unique violation', async () => {
    catalog = { '13': { gameId: 'game-catan' } };
    const boom = new Error('connection reset');
    db.gameExpansion.upsert.mockRejectedValue(boom);

    await expect(service.link(input({ baseExternalIds: ['13'] }))).rejects.toBe(boom);
  });
});
