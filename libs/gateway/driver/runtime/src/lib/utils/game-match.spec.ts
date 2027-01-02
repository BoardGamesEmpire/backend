import type { DatabaseService } from '@bge/database';
import { ContentType, Upstream } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { IncomingGame } from './game-match';
import { findMatchingGame } from './game-match';

const IGDB = { gatewayId: 'gw-igdb', upstream: Upstream.IGDB };
const STEAM = { gatewayId: 'gw-steam', upstream: Upstream.Steam };
const NO_UPSTREAM = { gatewayId: 'gw-none', upstream: null };

type DataGatewayOfLink = typeof IGDB | typeof NO_UPSTREAM | typeof STEAM;

describe('findMatchingGame (#927)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  /** An IGDB game that names a Steam app, unless `overrides` say otherwise. */
  const incoming = (overrides: Partial<IncomingGame> = {}): IncomingGame => ({
    ...IGDB,
    contentType: ContentType.BaseGame,
    crossReferences: [{ itemId: '620', upstream: Upstream.Steam }],
    externalId: '71',
    ...overrides,
  });

  const link = ({ gatewayId, upstream }: DataGatewayOfLink, externalId: string) => ({
    externalId,
    gateway: { upstream },
    gatewayId,
  });

  /** The row of one DataGateway link the query found, with every link of its game. */
  const found = (
    gameId: string,
    links: ReturnType<typeof link>[],
    contentType: ContentType = ContentType.BaseGame,
  ) => ({
    gameId,
    game: { contentType, gameSources: links },
  });

  const match = (game: IncomingGame) => findMatchingGame(db as unknown as DatabaseService, game);

  const answer = (...rows: ReturnType<typeof found>[]) => db.gameSource.findMany.mockResolvedValue(rows as never);

  it('asks nothing for a game with no cross-reference whose DataGateway has no upstream', async () => {
    await expect(match(incoming({ ...NO_UPSTREAM, crossReferences: [] }))).resolves.toEqual({
      kind: 'none',
    });
    expect(db.gameSource.findMany).not.toHaveBeenCalled();
  });

  // One query with the three as alternatives would read every DataGateway link
  // on the server.
  it('asks apart for the items named, for links naming this item, and for the item at the same upstream', async () => {
    answer();

    await match(
      incoming({
        crossReferences: [
          { itemId: '620', upstream: Upstream.Steam },
          { itemId: 'thing:13', upstream: Upstream.BoardGameGeek },
          { itemId: '621', upstream: Upstream.Steam },
        ],
      }),
    );

    const game = { is: { deletedAt: null } };
    expect(db.gameSource.findMany.mock.calls.map(([query]) => query?.where)).toEqual([
      { externalId: { in: ['620', '621'] }, game, gateway: { is: { upstream: 'Steam' } } },
      { externalId: { in: ['thing:13'] }, game, gateway: { is: { upstream: 'BoardGameGeek' } } },
      { crossReferences: { some: { itemId: '71', upstream: 'IGDB' } }, game },
      { externalId: '71', game, gateway: { is: { upstream: 'IGDB' } } },
    ]);
  });

  // An import asks on its transaction's client, which has one connection.
  it('starts a query only once the one before it is answered', async () => {
    let running = 0;
    db.gameSource.findMany.mockImplementation((async () => {
      running += 1;
      expect(running).toBe(1);
      await Promise.resolve();
      running -= 1;
      return [];
    }) as never);

    await match(incoming());

    expect(db.gameSource.findMany).toHaveBeenCalledTimes(3);
  });

  it('still looks for the items named when its own DataGateway has no upstream', async () => {
    answer(found('game-1', [link(STEAM, '620')]));

    await expect(match(incoming(NO_UPSTREAM))).resolves.toEqual({ gameId: 'game-1', kind: 'match' });
    expect(db.gameSource.findMany.mock.calls.map(([query]) => query?.where)).toEqual([
      { externalId: { in: ['620'] }, game: { is: { deletedAt: null } }, gateway: { is: { upstream: 'Steam' } } },
    ]);
  });

  it('answers none when no game is found', async () => {
    answer();

    await expect(match(incoming())).resolves.toEqual({ kind: 'none' });
  });

  it('answers a game two of its links reach once', async () => {
    const links = [link(STEAM, '620'), link({ ...IGDB, gatewayId: 'gw-igdb-plugin' }, '71')];
    answer(found('game-1', links), found('game-1', links));

    await expect(match(incoming())).resolves.toEqual({ gameId: 'game-1', kind: 'match' });
  });

  it('refuses several games that separate queries find', async () => {
    db.gameSource.findMany
      .mockResolvedValueOnce([found('game-1', [link(STEAM, '620')])] as never)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([found('game-2', [link({ ...IGDB, gatewayId: 'gw-igdb-plugin' }, '71')])] as never);

    await expect(match(incoming())).resolves.toEqual({
      gameIds: ['game-1', 'game-2'],
      kind: 'refused',
      reason: 'several',
    });
  });

  it('refuses several games', async () => {
    answer(found('game-1', [link(STEAM, '620')]), found('game-2', [link(STEAM, '621')]));

    await expect(match(incoming())).resolves.toEqual({
      gameIds: ['game-1', 'game-2'],
      kind: 'refused',
      reason: 'several',
    });
  });

  // One game at an upstream has one link per item: a second one would make two
  // different items there the same game.
  it.each([
    ['its own DataGateway', IGDB],
    ['another DataGateway of its upstream', { ...IGDB, gatewayId: 'gw-igdb-plugin' }],
  ])('refuses a game linked to a different item at %s', async (_label, dataGateway) => {
    answer(found('game-1', [link(STEAM, '620'), link(dataGateway, '72')]));

    await expect(match(incoming())).resolves.toEqual({
      gameIds: ['game-1'],
      kind: 'refused',
      reason: 'other-item-linked',
    });
  });

  it('refuses a game linked to a different item at its own DataGateway when that has no upstream', async () => {
    answer(found('game-1', [link(STEAM, '620'), link(NO_UPSTREAM, '72')]));

    await expect(match(incoming(NO_UPSTREAM))).resolves.toMatchObject({ reason: 'other-item-linked' });
  });

  // Two DataGateways without an upstream have nothing in common.
  it('takes a game linked to a different item at another DataGateway without an upstream', async () => {
    answer(found('game-1', [link(STEAM, '620'), link({ ...NO_UPSTREAM, gatewayId: 'gw-other' }, '72')]));

    await expect(match(incoming(NO_UPSTREAM))).resolves.toEqual({ gameId: 'game-1', kind: 'match' });
  });

  it.each([
    ['an add-on for a base game', ContentType.Expansion, ContentType.BaseGame],
    ['a base game for an add-on', ContentType.BaseGame, ContentType.DLC],
  ])('refuses %s', async (_label, stored, sent) => {
    answer(found('game-1', [link(STEAM, '620')], stored));

    await expect(match(incoming({ contentType: sent }))).resolves.toEqual({
      gameIds: ['game-1'],
      kind: 'refused',
      reason: 'add-on-mismatch',
    });
  });

  // The reason is logged, and the link to another item is the one an operator
  // can look up.
  it('names the other item when the game is an add-on mismatch too', async () => {
    answer(found('game-1', [link(STEAM, '620'), link(IGDB, '72')], ContentType.Expansion));

    await expect(match(incoming())).resolves.toMatchObject({ reason: 'other-item-linked' });
  });

  it.each([
    ["the stored game's content type is unknown", ContentType.Unknown, ContentType.Expansion],
    ["the incoming game's content type is unknown", ContentType.Expansion, ContentType.Unknown],
    ['both are add-ons', ContentType.Expansion, ContentType.DLC],
    ['neither is an add-on', ContentType.BaseGame, ContentType.Remaster],
  ])('takes the match when %s', async (_label, stored, sent) => {
    answer(found('game-1', [link(STEAM, '620')], stored));

    await expect(match(incoming({ contentType: sent }))).resolves.toEqual({
      gameId: 'game-1',
      kind: 'match',
    });
  });
});
