import { AuthType, ContentType, Upstream } from '@bge/database';
import type { IncomingGame, StoredCrossReference } from '@bge/gateway-registry';
import { findMatchingGame } from '@bge/gateway-registry';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Which stored game an incoming one is, against Postgres (#927). The matcher is
 * a query for each way to match and a few rules over their rows, and a mock
 * answers whatever it is told, so only a database shows that the queries find
 * them.
 */
describe('matching a game on its cross-references (#927)', () => {
  let db: TestDatabase;
  let igdb: string;
  let otherIgdb: string;
  let steam: string;
  let noUpstream: string;

  const addDataGateway = async (upstream: Upstream | null) => {
    const { id } = await db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        // A disabled DataGateway's links still say which game is which.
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

  beforeAll(() => {
    db = createTestDatabase();
  });

  beforeEach(async () => {
    igdb = await addDataGateway(Upstream.IGDB);
    otherIgdb = await addDataGateway(Upstream.IGDB);
    steam = await addDataGateway(Upstream.Steam);
    noUpstream = await addDataGateway(null);
  });

  afterAll(async () => {
    await db.close();
  });

  const steamApps = (...itemIds: string[]): StoredCrossReference[] =>
    itemIds.map((itemId) => ({ itemId, upstream: Upstream.Steam }));

  interface StoredLink {
    crossReferences?: StoredCrossReference[];
    externalId: string;
    gatewayId: string;
  }

  const store = async (
    links: StoredLink[],
    game: { contentType?: ContentType; deletedAt?: Date } = {},
  ): Promise<string> => {
    const { id } = await db.client.game.create({
      data: {
        title: 'Portal 2',
        ...game,
        gameSources: {
          create: links.map(({ crossReferences = [], ...link }) => ({
            ...link,
            crossReferences: { create: crossReferences },
          })),
        },
      },
      select: { id: true },
    });

    return id;
  };

  const incomingIgdb = (overrides: Partial<IncomingGame> = {}): IncomingGame => ({
    contentType: ContentType.BaseGame,
    crossReferences: steamApps('620'),
    externalId: '71',
    gatewayId: igdb,
    upstream: Upstream.IGDB,
    ...overrides,
  });

  const incomingSteam = (externalId = '620'): IncomingGame => ({
    contentType: ContentType.BaseGame,
    crossReferences: [],
    externalId,
    gatewayId: steam,
    upstream: Upstream.Steam,
  });

  const match = (incoming: IncomingGame) => findMatchingGame(db.client, incoming);

  it('finds the game linked to the item the incoming one names', async () => {
    const gameId = await store([{ externalId: '620', gatewayId: steam }]);

    await expect(match(incomingIgdb())).resolves.toEqual({ gameId, kind: 'match' });
  });

  it('finds the game whose link names the incoming item', async () => {
    const gameId = await store([{ crossReferences: steamApps('620'), externalId: '71', gatewayId: igdb }]);

    await expect(match(incomingSteam())).resolves.toEqual({ gameId, kind: 'match' });
  });

  it('finds the game another DataGateway of the same upstream brought', async () => {
    const gameId = await store([{ externalId: '71', gatewayId: otherIgdb }]);

    await expect(match(incomingIgdb({ crossReferences: [] }))).resolves.toEqual({ gameId, kind: 'match' });
  });

  it('refuses an item two games name', async () => {
    const gameIds = [
      await store([{ crossReferences: steamApps('620'), externalId: '71', gatewayId: igdb }]),
      await store([{ crossReferences: steamApps('620'), externalId: '72', gatewayId: igdb }]),
    ];

    const result = await match(incomingSteam());

    expect(result).toMatchObject({ kind: 'refused', reason: 'several' });
    expect(result.kind === 'refused' && [...result.gameIds].sort()).toEqual(gameIds.sort());
  });

  // No part of the query finds the link that refuses: it only shows among the
  // game's other links.
  it('refuses a second Steam app that one IGDB game names', async () => {
    const gameId = await store([
      { crossReferences: steamApps('620', '621'), externalId: '71', gatewayId: igdb },
      { externalId: '620', gatewayId: steam },
    ]);

    await expect(match(incomingSteam('621'))).resolves.toEqual({
      gameIds: [gameId],
      kind: 'refused',
      reason: 'other-item-linked',
    });
  });

  it('refuses an add-on for a base game', async () => {
    const gameId = await store([{ crossReferences: steamApps('620'), externalId: '71', gatewayId: igdb }], {
      contentType: ContentType.Expansion,
    });

    await expect(match(incomingSteam())).resolves.toEqual({
      gameIds: [gameId],
      kind: 'refused',
      reason: 'add-on-mismatch',
    });
  });

  // Its external IDs are its own, so 620 there is not Steam's 620.
  it('leaves out a DataGateway with no upstream, whatever its external IDs', async () => {
    await store([{ externalId: '620', gatewayId: noUpstream }]);

    await expect(match(incomingIgdb())).resolves.toEqual({ kind: 'none' });
  });

  it('leaves out a deleted game', async () => {
    await store([{ externalId: '620', gatewayId: steam }], { deletedAt: new Date() });

    await expect(match(incomingIgdb())).resolves.toEqual({ kind: 'none' });
  });
});
