import type { MigrationDatabase } from '../support/migration-database';
import { createMigrationDatabase } from '../support/migration-database';

/**
 * The migration that lets import activity list products, run over a database
 * that already lists a game (#2062). That an entry names a game or a product,
 * never both and never neither, is a check only the database makes.
 */
describe('listing products in import activity (#2062)', () => {
  let database: MigrationDatabase;

  beforeAll(async () => {
    database = await createMigrationDatabase('bge_import_activity', '20270103000100_import_activity_products');

    await database.db.query(`
      INSERT INTO games (id, title, updated_at) VALUES ('game', 'Game', now());
      INSERT INTO products (id, title, kind, updated_at) VALUES ('product', 'Product', 'Book', now());
      INSERT INTO data_gateways (id, name, connection_url, connection_port, auth_type, updated_at)
        VALUES ('gateway', 'gateway-2062', 'localhost', 50099, 'None', now());
      INSERT INTO import_activities (id, game_id, gateway_id, game_title) VALUES ('old', 'game', 'gateway', 'Game');
    `);

    await database.migrate();
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  const list = (id: string, gameId: string | null, productId: string | null) =>
    database.db.query(
      `INSERT INTO import_activities (id, game_id, product_id, gateway_id, title) VALUES ($1, $2, $3, 'gateway', 'Title')`,
      [id, gameId, productId],
    );

  it('keeps a game listed before, with its title', async () => {
    await expect(
      database.column(
        `SELECT json_build_array(game_id, product_id, title) AS value FROM import_activities WHERE id = 'old'`,
      ),
    ).resolves.toEqual([['game', null, 'Game']]);
  });

  it('takes an entry that names a product', async () => {
    await expect(list('product', null, 'product')).resolves.toMatchObject({ rowCount: 1 });
  });

  it.each([
    ['both a game and a product', 'game', 'product'],
    ['neither', null, null],
  ])('refuses an entry that names %s', async (_case, gameId, productId) => {
    await expect(list('refused', gameId, productId)).rejects.toMatchObject({
      code: '23514',
      constraint: 'import_activities_one_target',
    });
  });
});
