import type { Household, Plugin } from '@bge/database';
import { loadSetSecretNames, PluginGrantScope } from '@bge/database';
import { PluginSecretService } from '@bge/plugin';
import { EncryptionService } from '@bge/services';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeActivityPlugin, outcomeOf } from './plugin-activity-fixtures';

/** SQLSTATE `check_violation`: Postgres refused the row on a CHECK constraint. */
const SQLSTATE_CHECK_VIOLATION = '23514';

/** One secret row as a spec arranges it. Each insert gets a name of its own, so a refusal can only be a CHECK's. */
interface ArrangedSecret {
  readonly householdId?: string | null;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly scopeType: PluginGrantScope;
  readonly userId?: string | null;
}

/**
 * What the plugin secret table guarantees on its own, in Postgres (#581).
 *
 * A secret names its consent unit twice, as an activity bucket does (why: the
 * model's doc in `plugin-secret.prisma`). The hand-written CHECKs that keep the
 * two in step are held here, and so is the rows' life: a deleted plugin,
 * household or user takes its secrets along.
 *
 * Rows are arranged with raw inserts, so the database answers and nothing in
 * front of it. The last test drives `PluginSecretService`, the one owner of
 * the ciphertext, against the real table.
 */
describe('plugin secret store (#581)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const arrangePlugin = (): Promise<Plugin> => arrangeActivityPlugin(db);

  /**
   * A bare household row: the product only soft-deletes a household, and a
   * member's row restricts a hard delete, so this one never gets members.
   */
  const arrangeHousehold = async (): Promise<Household> => {
    const { user: creator } = await actors.user();

    return db.client.household.create({ data: { name: 'Plugin secret store', createdById: creator.id } });
  };

  const insertSecret = (secret: ArrangedSecret): Promise<number> => db.client.$executeRaw`
    INSERT INTO plugin_secrets (plugin_id, scope_type, scope_id, household_id, user_id, name, ciphertext, updated_at)
    VALUES (
      ${secret.pluginId}, ${secret.scopeType}::"PluginGrantScope", ${secret.scopeId ?? ''},
      ${secret.householdId ?? null}, ${secret.userId ?? null},
      ${`secret${randomUUID().replaceAll('-', '')}`}, 'not-a-real-ciphertext', now()
    )
  `;

  /** The one owner of the ciphertext, under a key of the spec's own. */
  const encryption = new EncryptionService({ get: () => 'an-e2e-encryption-key' } as unknown as ConstructorParameters<
    typeof EncryptionService
  >[0]);
  const secrets = new PluginSecretService(encryption);

  const secretCount = (where: { householdId?: string; pluginId?: string; userId?: string }): Promise<number> =>
    db.client.pluginSecret.count({ where });

  it('a deleted household or user takes its secrets along (#581)', async () => {
    const plugin = await arrangePlugin();
    const household = await arrangeHousehold();
    const { user } = await actors.user();
    await insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.Server });
    await insertSecret({
      pluginId: plugin.id,
      scopeType: PluginGrantScope.Household,
      scopeId: household.id,
      householdId: household.id,
    });
    await insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: user.id });
    expect(await secretCount({ pluginId: plugin.id })).toBe(3);

    await db.client.$executeRaw`DELETE FROM households WHERE id = ${household.id}`;
    await db.client.$executeRaw`DELETE FROM users WHERE id = ${user.id}`;

    // The Server unit's secret is the plugin's, so it stays.
    await expect(db.client.pluginSecret.findMany({ where: { pluginId: plugin.id } })).resolves.toEqual([
      expect.objectContaining({ scopeType: PluginGrantScope.Server, householdId: null, userId: null }),
    ]);
  });

  it('a deleted plugin takes its secrets along (#581)', async () => {
    const plugin = await arrangePlugin();
    await insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.Server });

    await db.client.$executeRaw`DELETE FROM plugins WHERE id = ${plugin.id}`;

    expect(await secretCount({ pluginId: plugin.id })).toBe(0);
  });

  it('the CHECKs refuse a Server row with a household id (#581)', async () => {
    const plugin = await arrangePlugin();
    const household = await arrangeHousehold();

    // The control: the Server unit's row carries the empty-string sentinel and neither key.
    await expect(outcomeOf(insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.Server }))).resolves.toBe(
      'accepted',
    );

    await expect(
      outcomeOf(insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.Server, householdId: household.id })),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
    await expect(
      outcomeOf(insertSecret({ pluginId: plugin.id, scopeType: PluginGrantScope.Server, scopeId: household.id })),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
  });

  it('the CHECKs refuse a household or user row whose key disagrees with its scope id (#581)', async () => {
    const plugin = await arrangePlugin();
    const household = await arrangeHousehold();
    const [{ user }, { user: other }] = await Promise.all([actors.user(), actors.user()]);
    const householdRow = {
      pluginId: plugin.id,
      scopeType: PluginGrantScope.Household,
      scopeId: household.id,
      householdId: household.id,
    };
    const userRow = { pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: user.id };

    // The controls: each row carries its own unit's key and no other.
    await expect(outcomeOf(insertSecret(householdRow))).resolves.toBe('accepted');
    await expect(outcomeOf(insertSecret(userRow))).resolves.toBe('accepted');

    // No key at all: `household_id = scope_id` alone is NULL here, which a
    // CHECK lets through, so the constraint must say IS NOT NULL.
    await expect(outcomeOf(insertSecret({ ...householdRow, householdId: null }))).resolves.toBe(
      SQLSTATE_CHECK_VIOLATION,
    );
    await expect(outcomeOf(insertSecret({ ...userRow, userId: null }))).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
    // Another real user as the key, so the foreign key holds and only the CHECK can refuse.
    await expect(outcomeOf(insertSecret({ ...userRow, userId: other.id }))).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
    await expect(outcomeOf(insertSecret({ ...householdRow, userId: user.id }))).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
    await expect(outcomeOf(insertSecret({ ...userRow, householdId: household.id }))).resolves.toBe(
      SQLSTATE_CHECK_VIOLATION,
    );
  });

  it('stores only ciphertext, and reads a set secret back as status and value (#581)', async () => {
    const plugin = await arrangePlugin();
    const household = await arrangeHousehold();
    const unit = { scopeType: 'Household', householdId: household.id } as const;
    const declared = [{ name: 'apiKey', label: 'API key', required: true }];
    const value = 'sk-live-e2e-0123456789';

    await expect(
      db.client.$transaction((tx) => secrets.write(tx, { pluginId: plugin.id, unit, changes: { apiKey: value } })),
    ).resolves.toEqual(['apiKey']);

    const rows = await db.client.$queryRaw<{ ciphertext: string }[]>`
      SELECT ciphertext FROM plugin_secrets WHERE plugin_id = ${plugin.id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].ciphertext).not.toContain(value);

    await expect(secrets.status(db.client, { pluginId: plugin.id, unit, declared })).resolves.toEqual([
      { name: 'apiKey', set: true, updatedAt: expect.any(Date) },
    ]);
    await expect(secrets.reveal(db.client, { pluginId: plugin.id, unit, declared })).resolves.toEqual({
      values: { apiKey: value },
      undecryptable: [],
    });

    await expect(
      db.client.$transaction((tx) => secrets.write(tx, { pluginId: plugin.id, unit, changes: { apiKey: null } })),
    ).resolves.toEqual(['apiKey']);
    expect(await secretCount({ pluginId: plugin.id })).toBe(0);
  });

  // Prisma's validation error prints every argument of the call, the
  // ciphertext among them; the service replaces it (#581).
  it('refuses a malformed write with an error that carries neither the value nor its ciphertext (#581)', async () => {
    const value = 'sk-live-e2e-malformed-0123456789';
    const encrypt = jest.spyOn(encryption, 'encrypt');

    try {
      const failure = await db.client
        .$transaction((tx) =>
          secrets.write(tx, {
            pluginId: undefined as unknown as string,
            unit: { scopeType: 'Server' },
            changes: { apiKey: value },
          }),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );

      expect(failure).toBeInstanceOf(Error);
      const ciphertext = encrypt.mock.results[0]?.value as string;
      expect(ciphertext).toEqual(expect.any(String));
      const text = `${String(failure)} ${(failure as Error).stack ?? ''} ${String((failure as Error).cause)}`;
      expect(text).toContain('could not be written');
      expect(text).not.toContain(value);
      expect(text).not.toContain(ciphertext);
    } finally {
      encrypt.mockRestore();
    }
  });

  it('loadSetSecretNames reads several units for several plugins in one go (#581)', async () => {
    const [first, second] = await Promise.all([arrangePlugin(), arrangePlugin()]);
    const household = await arrangeHousehold();
    const { user } = await actors.user();
    const server = { scopeType: 'Server' } as const;
    const householdUnit = { scopeType: 'Household', householdId: household.id } as const;
    const userUnit = { scopeType: 'User', userId: user.id } as const;
    await db.client.$transaction(async (tx) => {
      await secrets.write(tx, { pluginId: first.id, unit: server, changes: { token: 'a' } });
      await secrets.write(tx, { pluginId: first.id, unit: householdUnit, changes: { apiKey: 'b', webhookUrl: 'c' } });
      await secrets.write(tx, { pluginId: second.id, unit: userUnit, changes: { apiKey: 'd' } });
    });

    const names = await loadSetSecretNames(db.client, {
      pluginIds: [first.id, second.id],
      units: [server, householdUnit, userUnit],
    });

    expect(names.of(server, first.id)).toEqual(new Set(['token']));
    expect(names.of(householdUnit, first.id)).toEqual(new Set(['apiKey', 'webhookUrl']));
    expect(names.of(userUnit, second.id)).toEqual(new Set(['apiKey']));
    expect(names.of(server, second.id)).toEqual(new Set());
    expect(names.of(userUnit, first.id)).toEqual(new Set());
  });
});
