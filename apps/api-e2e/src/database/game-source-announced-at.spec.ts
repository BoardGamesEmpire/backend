import type { MigrationDatabase } from '../support/migration-database';
import { createMigrationDatabase } from '../support/migration-database';

/**
 * The migration that records when an import announced a game, run over a
 * database that already holds an imported game (#2069). A game link left
 * unannounced would be announced by the next re-import, long after it came.
 */
describe('marking the games already imported as announced (#2069)', () => {
  let database: MigrationDatabase;

  const addSource = (id: string) =>
    database.db.query(`
      INSERT INTO game_sources (id, game_id, gateway_id, external_id, created_at, updated_at)
        VALUES ('${id}', 'game', 'gateway', '${id}', '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z')
    `);

  beforeAll(async () => {
    database = await createMigrationDatabase('bge_announced_at', '20270103000000_game_source_announced_at');

    await database.db.query(`
      INSERT INTO games (id, title, updated_at) VALUES ('game', 'Game', now());
      INSERT INTO data_gateways (id, name, connection_url, connection_port, auth_type, updated_at)
        VALUES ('gateway', 'gateway-2069', 'localhost', 50099, 'None', now());
    `);
    await addSource('old');

    await database.migrate();
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('marks a game link that was there before as announced when it was made', async () => {
    await expect(
      database.column(`SELECT announced_at = created_at AS value FROM game_sources WHERE id = 'old'`),
    ).resolves.toEqual([true]);
  });

  it('leaves a game link made since unannounced', async () => {
    await addSource('new');

    await expect(database.column(`SELECT announced_at AS value FROM game_sources WHERE id = 'new'`)).resolves.toEqual([
      null,
    ]);
  });
});
