import type { MigrationDatabase } from '../support/migration-database';
import { createMigrationDatabase } from '../support/migration-database';

/**
 * The migration that drops the content type `Accessory`, run over a database
 * that still holds accessory games (#1580).
 */
describe('dropping the accessory content type (#1580)', () => {
  let database: MigrationDatabase;

  const column = (sql: string) => database.column(sql);

  beforeAll(async () => {
    database = await createMigrationDatabase('bge_drop_accessory', '20270102000000_drop_accessory_content_type');

    await database.db.query(`
      INSERT INTO games (id, title, content_type, updated_at) VALUES
        ('base', 'Base', 'BaseGame', now()),
        ('expansion', 'Expansion', 'Expansion', now()),
        ('insert', 'Insert', 'Accessory', now()),
        ('tray', 'Tray', 'Expansion', now());
      INSERT INTO platforms (id, name, slug, platform_type, updated_at)
        VALUES ('tabletop', 'Tabletop 1580', 'tabletop-1580', 'Tabletop', now());
      INSERT INTO platform_games (id, game_id, platform_id, content_type, updated_at)
        VALUES
          ('insert-tabletop', 'insert', 'tabletop', 'Accessory', now()),
          ('tray-tabletop', 'tray', 'tabletop', 'Accessory', now());
      INSERT INTO game_expansions (id, base_game_id, expansion_game_id, updated_at) VALUES
        ('expansion-link', 'base', 'expansion', now()),
        ('insert-link', 'base', 'insert', now()),
        ('tray-link', 'base', 'tray', now());
      INSERT INTO data_gateways (id, name, connection_url, connection_port, auth_type, coverage_content_types, updated_at)
        VALUES ('gateway', 'gateway-1580', 'localhost', 50099, 'None', '{BaseGame,Accessory,Expansion}', now());
    `);

    await database.migrate();
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('makes an accessory game and its platform game Unknown', async () => {
    await expect(column(`SELECT content_type AS value FROM games WHERE id = 'insert'`)).resolves.toEqual(['Unknown']);
    await expect(column(`SELECT content_type AS value FROM platform_games`)).resolves.toEqual(['Unknown', 'Unknown']);
  });

  // The tray is an accessory on one platform only, so its game keeps its link.
  it('removes an accessory game’s add-on link, and no other', async () => {
    await expect(column(`SELECT id AS value FROM game_expansions ORDER BY id`)).resolves.toEqual([
      'expansion-link',
      'tray-link',
    ]);
  });

  it('takes it off a DataGateway’s coverage', async () => {
    await expect(column(`SELECT coverage_content_types::text[] AS value FROM data_gateways`)).resolves.toEqual([
      ['BaseGame', 'Expansion'],
    ]);
  });

  it('leaves the type without it, and the columns with their defaults', async () => {
    await expect(column(`SELECT to_regtype('content_types_old')::text AS value`)).resolves.toEqual([null]);
    await expect(column(`SELECT unnest(enum_range(NULL::content_types))::text AS value`)).resolves.toEqual([
      'BaseGame',
      'Bundle',
      'DLC',
      'Expansion',
      'Remake',
      'Remaster',
      'StandaloneExpansion',
      'Unknown',
      'ExpandedEdition',
      'Mod',
      'Port',
    ]);

    await database.db.query(`INSERT INTO games (id, title, updated_at) VALUES ('new', 'New', now())`);
    await database.db.query(`
      INSERT INTO data_gateways (id, name, connection_url, connection_port, auth_type, updated_at)
        VALUES ('new', 'new-1580', 'localhost', 50099, 'None', now())
    `);

    await expect(column(`SELECT content_type AS value FROM games WHERE id = 'new'`)).resolves.toEqual(['BaseGame']);
    await expect(
      column(`SELECT coverage_content_types::text[] AS value FROM data_gateways WHERE id = 'new'`),
    ).resolves.toEqual([[]]);
  });
});
