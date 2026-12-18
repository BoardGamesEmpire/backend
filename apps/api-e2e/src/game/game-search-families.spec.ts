import { ResourceType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * `GET /games/search/families` (#1450): the games in a DataGateway search
 * result's families, a page of each, named by the game's external ID at the
 * DataGateway or by one family's.
 *
 * This suite runs no coordinator, so a request that reaches it finds its
 * DataGateway unavailable. The rest are the refusals, answered before one
 * would be asked.
 */
describe('game search families', () => {
  const baseUrl = requireBaseUrl(process.env);
  const FAMILIES_PATH = '/api/games/search/families';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const families = (caller: Caller, query: Record<string, string>) =>
    request(baseUrl).get(FAMILIES_PATH).query(query).set(caller.headers);

  // Asking the DataGateways sends a request upstream on the server's
  // credentials, which an anonymous user may not do, either way in (#1076).
  it('refuses an anonymous user either way in', async () => {
    const anonymousUser = await actors.anonymous();

    await families(anonymousUser, { gatewayId: 'bgg', externalId: '13' }).expect(403);
    await families(anonymousUser, { gatewayId: 'bgg', familyExternalId: '3' }).expect(403);
  });

  // Every signed-in user may ask the DataGateways; a key that may read games
  // but not ask them is the actor the route's own check refuses.
  it('refuses an API key that may read games but not ask the DataGateways', async () => {
    const key = await mintApiKey(baseUrl, db.client, await actors.user(), {
      slugs: ['read:game:public'],
      resourceType: ResourceType.Game,
    });

    await families(key, { gatewayId: 'bgg', externalId: '13' }).expect(403);
  });

  it('answers 400 when both ways in or neither are given', async () => {
    const user = await actors.user();

    const both = await families(user, { gatewayId: 'bgg', externalId: '13', familyExternalId: '3' }).expect(400);
    await families(user, { gatewayId: 'bgg' }).expect(400);

    expect(JSON.stringify(both.body)).toContain('one way');
  });

  it.each([
    ['a limit of 51', { limit: '51' }],
    ['a limit of 0', { limit: '0' }],
    ['an offset of -1', { offset: '-1' }],
    ['an offset of 100001', { offset: '100001' }],
    ['an external ID past 128 characters', { externalId: '1'.repeat(129) }],
    ['no DataGateway', { gatewayId: '' }],
  ])('answers 400 for %s', async (_, fields) => {
    const user = await actors.user();

    await families(user, { gatewayId: 'bgg', externalId: '13', ...fields }).expect(400);
  });

  // The page arrives as numbers, and a DataGateway that can't be reached is
  // unavailable, not a family with no games.
  it('pages a family at a DataGateway it can’t reach as unavailable', async () => {
    const user = await actors.user();
    const gatewayId = `e2e-missing-${randomUUID()}`;

    const response = await families(user, { gatewayId, familyExternalId: '3', limit: '5', offset: '10' }).expect(200);

    expect(response.body).toEqual({
      correlationId: expect.any(String),
      families: [{ family: { externalId: '3' }, resultsBySource: {}, unavailableSources: [gatewayId] }],
    });
  });

  it('answers no families, with the DataGateway unavailable, when it can’t read the game', async () => {
    const user = await actors.user();
    const gatewayId = `e2e-missing-${randomUUID()}`;

    const response = await families(user, { gatewayId, externalId: '13', limit: '5', offset: '10' }).expect(200);

    expect(response.body).toEqual({ correlationId: expect.any(String), families: [], unavailableSources: [gatewayId] });
  });
});
