import type { Plugin } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeInventoryPlugin } from './inventory-fixtures';

/**
 * A settings key named like an `Object.prototype` method (#581). The global
 * pipe's class-transformer pass dropped such a key from `config` and
 * `secrets`, so a write could store a document other than the one sent, and
 * a secrets body `{ toString: 'x' }` answered 200 having changed nothing
 * where it should be refused as an undeclared secret.
 */
describe('settings keys named like Object.prototype methods (#581)', () => {
  const baseUrl = requireBaseUrl(process.env);

  const SETTINGS: PluginManifest['config'] = {
    server: {
      schema: { type: 'object', properties: { retries: { type: 'number' } } },
      secrets: [{ name: 'apiKey', label: 'API key', required: false }],
    },
  };

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  interface Arranged {
    readonly admin: SessionActor;
    readonly plugin: Plugin;
  }

  const arrange = async (): Promise<Arranged> => ({
    admin: await actors.admin(),
    plugin: await arrangeInventoryPlugin(db.client, { manifest: { scope: 'server', config: SETTINGS } }),
  });

  const patch = ({ admin, plugin }: Arranged, body: string) =>
    request(baseUrl)
      .patch(`/api/plugins/${plugin.slug}/settings`)
      .set(admin.headers)
      .set('Content-Type', 'application/json')
      .send(body);

  it('PATCH { secrets: { toString: "x" } } is a 422 with secret-undeclared, not a 200 that changes nothing (#581)', async () => {
    const arranged = await arrange();

    const response = await patch(arranged, '{"secrets":{"toString":"x"}}').expect(422);

    expect(response.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.toString', keyword: 'secret-undeclared' }),
    ]);
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
  });

  it('stores a document whose keys are named like Object.prototype methods exactly as sent (#581)', async () => {
    const arranged = await arrange();
    const sent = { retries: 2, toString: 1, nested: { valueOf: 2, hasOwnProperty: { isPrototypeOf: 3 } } };

    const response = await patch(arranged, JSON.stringify({ config: sent })).expect(200);

    expect(response.body.plugin.config).toEqual(sent);
    const stored = await db.client.plugin.findUniqueOrThrow({
      where: { id: arranged.plugin.id },
      select: { config: true },
    });
    expect(stored.config).toEqual(sent);
  });
});
