import { AuditContextModule, AuditContextService, PluginActorScope } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import { DatabaseModule, DatabaseService, PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import {
  PluginConfigSchemaService,
  PluginSecretService,
  PluginUnitSettingsReader,
  buildPluginModuleOptions,
} from '@bge/plugin';
import { ServicesModule } from '@bge/services';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { WORKSPACE_ROOT } from '@bge/testing-e2e/child-process';
import { PluginUnitNotServedError } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { ConfigModule, registerAs } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readConsentSurface, sendSwitchOn, switchOnBody } from './consent-act-fixtures';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import { FIXTURE_ACT_ID } from './plugin-row-fixtures';

/**
 * What plugin code reads through `context.config.unit()` and
 * `context.secrets.unit()` (#228, #581), over a real database and real
 * ciphertext. The state is arranged over HTTP, as a user and a household
 * owner arrange it: a fixture plugin is installed, a user and a household
 * switch it on with settings and secrets, and the household switches it off.
 * The read is the runtime's own `PluginUnitSettingsReader`, built from the
 * real database, the real encryption service and the real CLS actor scope,
 * and called inside a plugin actor as the plugin's context calls it.
 *
 * The api does not hand plugin code to a spec in-process, so the reader is
 * compiled in this process as `shared-graph-cache` compiles the permissions
 * module. It reads the one database the api writes, and it decrypts under
 * the api's own key, resolved as the api resolves it: the environment, then
 * the workspace `.env`, then the test default.
 */
describe('a plugin reads the settings and secrets of the unit it acts for (#228)', () => {
  const baseUrl = requireBaseUrl(process.env);

  /**
   * The api's own default key under `NODE_ENV=test`, used when neither the
   * environment nor `.env` sets one: `defaultsFor.test` of `encryption_key`
   * in apps/api/src/app/configuration/system.config.ts.
   */
  const TEST_ENCRYPTION_KEY = 'test-secret';

  /** REQUIRED at user scope. An allowlisted public read, which a user-scope consent may hold (#591). */
  const USER_CHECK: Check = {
    slug: 'read:game_collection:public',
    required: true,
    reason: { en: 'Shows public collections in each member’s digest.' },
    consentScope: 'user',
  };

  const SETTINGS: PluginManifest['config'] = {
    server: { schema: { type: 'object' }, secrets: [] },
    household: {
      schema: { type: 'object', properties: { channel: { type: 'string' } } },
      required: false,
      secrets: [{ name: 'webhookToken', label: 'Webhook token', required: true }],
    },
    user: {
      schema: { type: 'object', properties: { digestDay: { type: 'string' } } },
      required: false,
      secrets: [
        { name: 'personalToken', label: 'Personal token', required: true },
        { name: 'calendarKey', label: 'Calendar key', required: false },
      ],
    },
  };

  let db: TestDatabase;
  let actors: Actors;
  let module: TestingModule;
  let reader: PluginUnitSettingsReader;
  let scope: PluginActorScope;

  beforeAll(async () => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });

    module = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({ global: true }),
        ConfigModule.forRoot({
          isGlobal: true,
          // Expanded as the API child expands it, so both read one key: an empty
          // DATA_ENCRYPTION_KEY in the environment is filled from `.env` here as
          // it is there, and the test default applies only when neither sets one.
          expandVariables: true,
          envFilePath: path.join(WORKSPACE_ROOT, '.env'),
          load: [
            registerAs('system', () => ({
              encryption_key: process.env['DATA_ENCRYPTION_KEY'] || TEST_ENCRYPTION_KEY,
            })),
          ],
        }),
        AuditContextModule,
        DatabaseModule,
        ServicesModule,
      ],
      providers: [
        PluginConfigSchemaService,
        PluginSecretService,
        {
          provide: PluginUnitSettingsReader,
          inject: [DatabaseService, AuditContextService, PluginConfigSchemaService, PluginSecretService],
          // The Server unit's snapshots are the only readers left out: both units
          // under test are a user's and a household's own, which are read from
          // the database on every call.
          useFactory: (
            database: DatabaseService,
            auditContext: AuditContextService,
            schemas: PluginConfigSchemaService,
            secrets: PluginSecretService,
          ) =>
            new PluginUnitSettingsReader(
              database,
              auditContext,
              schemas,
              secrets,
              undefined as never,
              undefined as never,
              buildPluginModuleOptions(),
            ),
        },
      ],
    }).compile();
    await module.init();

    reader = module.get(PluginUnitSettingsReader);
    scope = module.get(PluginActorScope);
  });

  afterAll(async () => {
    await module.close();
    await db.close();
  });

  /** A value no other row or body can hold, so a read that returns it read this test's own write. */
  const secretValue = (): string => `secret-value-${randomUUID()}`;

  interface Arranged {
    readonly householdId: string;
    readonly owner: SessionActor;
    readonly plugin: Plugin;
  }

  /** A household-scope plugin, its server consent given, with a user check, and a household its owner may switch it on for. */
  const arrange = async (): Promise<Arranged> => {
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner });
    const plugin = await arrangeInventoryPlugin(db.client, {
      checks: [USER_CHECK],
      manifest: { scope: 'household', config: SETTINGS },
    });
    await db.client.pluginGrant.create({
      data: {
        pluginId: plugin.id,
        scopeType: PluginGrantScope.Server,
        scopeId: '',
        permissionSlug: `plugin|${plugin.slug}|manage:digest`,
        status: PluginGrantStatus.Granted,
        actId: FIXTURE_ACT_ID,
        decidedAt: new Date(),
        decidedRiskLevel: RiskLevel.Low,
      },
    });

    return { householdId: household.id, owner, plugin };
  };

  const switchOnUser = async (arranged: Arranged, extra: Record<string, unknown>) => {
    const surface = await readConsentSurface(baseUrl, arranged.owner, 'me', arranged.plugin.slug);
    const body = switchOnBody(surface, { [USER_CHECK.slug]: PluginGrantStatus.Granted });

    return sendSwitchOn(baseUrl, arranged.owner, 'me', arranged.plugin.slug, { ...body, ...extra }).expect(200);
  };

  const switchOnHousehold = async (arranged: Arranged, extra: Record<string, unknown>) => {
    const unit = { householdId: arranged.householdId };
    const surface = await readConsentSurface(baseUrl, arranged.owner, unit, arranged.plugin.slug);

    return sendSwitchOn(baseUrl, arranged.owner, unit, arranged.plugin.slug, {
      ...switchOnBody(surface),
      ...extra,
    }).expect(200);
  };

  const switchOffHousehold = (arranged: Arranged) =>
    request(baseUrl)
      .post(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/disable`)
      .set(arranged.owner.headers)
      .send({})
      .expect(200);

  /** The unit's settings and secrets as plugin code reads them: inside a plugin actor acting for `unit`. */
  const readAs = (
    arranged: Arranged,
    unit: Parameters<PluginActorScope['run']>[1],
  ): Promise<{ config: Readonly<Record<string, unknown>>; secrets: Readonly<Record<string, string>> }> =>
    scope.run(arranged.plugin.id, unit, 'plugin-unit-handover-e2e', async () => ({
      config: await reader.config(arranged.plugin.slug, arranged.plugin.id),
      secrets: await reader.secrets(arranged.plugin.slug, arranged.plugin.id),
    }));

  it("a plugin acting for a served user reads that user's settings and secrets (#228)", async () => {
    const arranged = await arrange();
    const token = secretValue();
    const calendarKey = secretValue();
    const householdToken = secretValue();

    // A household of the same plugin holds its own settings and secret, which
    // the user's unit must never be handed.
    await switchOnHousehold(arranged, { config: { channel: 'family' }, secrets: { webhookToken: householdToken } });
    await switchOnUser(arranged, {
      config: { digestDay: 'monday' },
      secrets: { personalToken: token, calendarKey },
    });

    const read = await readAs(arranged, { scopeType: 'User', userId: arranged.owner.user.id });

    // The secrets crossed the API as ciphertext, and decrypt here under the api's key.
    expect(read.config).toEqual({ digestDay: 'monday' });
    expect(read.secrets).toEqual({ personalToken: token, calendarKey });
    expect(Object.isFrozen(read.config)).toBe(true);
    expect(Object.isFrozen(read.secrets)).toBe(true);
    expect(JSON.stringify(read)).not.toContain(householdToken);

    // Read again on every call: a rotation over HTTP is seen by the next read.
    const rotated = secretValue();
    await request(baseUrl)
      .patch(`/api/users/me/plugins/${arranged.plugin.slug}/settings`)
      .set(arranged.owner.headers)
      .send({ secrets: { personalToken: rotated } })
      .expect(200);

    expect((await readAs(arranged, { scopeType: 'User', userId: arranged.owner.user.id })).secrets).toEqual({
      personalToken: rotated,
      calendarKey,
    });

    // Outside any actor scope there is no unit to read: refused, naming no unit.
    const outside = await reader.config(arranged.plugin.slug, arranged.plugin.id).catch((error: unknown) => error);
    expect(outside).toBeInstanceOf(PluginUnitNotServedError);
    expect(outside).toEqual(expect.objectContaining({ code: 'PLUGIN_UNIT_NOT_SERVED', scopeType: null }));
    await expect(reader.secrets(arranged.plugin.slug, arranged.plugin.id)).rejects.toBeInstanceOf(
      PluginUnitNotServedError,
    );
  });

  it('a plugin acting for a household that is switched off is refused (#390)', async () => {
    const arranged = await arrange();
    const householdToken = secretValue();
    const household = { scopeType: 'Household', householdId: arranged.householdId } as const;

    await switchOnHousehold(arranged, { config: { channel: 'family' }, secrets: { webhookToken: householdToken } });

    // Served while it is on.
    const served = await readAs(arranged, household);
    expect(served.config).toEqual({ channel: 'family' });
    expect(served.secrets).toEqual({ webhookToken: householdToken });

    await switchOffHousehold(arranged);

    // The household's settings and secret are retained for its next switch-on,
    // and the plugin is still refused them: never handed an empty record.
    expect(
      await db.client.householdPlugin.findUnique({
        where: { householdId_pluginId: { householdId: arranged.householdId, pluginId: arranged.plugin.id } },
        select: { config: true },
      }),
    ).toEqual({ config: { channel: 'family' } });
    expect(
      await db.client.pluginSecret.count({
        where: {
          pluginId: arranged.plugin.id,
          scopeType: PluginGrantScope.Household,
          scopeId: arranged.householdId,
        },
      }),
    ).toBe(1);
    const refused = await readAs(arranged, household).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PluginUnitNotServedError);
    expect(refused).toEqual(
      expect.objectContaining({
        code: 'PLUGIN_UNIT_NOT_SERVED',
        pluginSlug: arranged.plugin.slug,
        scopeType: 'Household',
      }),
    );
    await expect(
      scope.run(arranged.plugin.id, household, 'plugin-unit-handover-e2e', () =>
        reader.secrets(arranged.plugin.slug, arranged.plugin.id),
      ),
    ).rejects.toMatchObject({ code: 'PLUGIN_UNIT_NOT_SERVED', scopeType: 'Household' });
  });

  it('a plugin acting for a user who switched it off is refused (#228)', async () => {
    const arranged = await arrange();
    const token = secretValue();
    const user = { scopeType: 'User', userId: arranged.owner.user.id } as const;

    await switchOnUser(arranged, { config: { digestDay: 'monday' }, secrets: { personalToken: token } });

    // Served while it is on.
    expect((await readAs(arranged, user)).secrets).toEqual({ personalToken: token });

    await request(baseUrl)
      .post(`/api/users/me/plugins/${arranged.plugin.slug}/disable`)
      .set(arranged.owner.headers)
      .send({})
      .expect(200);

    // Retained for the user's next switch-on, and refused to the plugin.
    const refused = await readAs(arranged, user).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PluginUnitNotServedError);
    expect(refused).toEqual(
      expect.objectContaining({ code: 'PLUGIN_UNIT_NOT_SERVED', pluginSlug: arranged.plugin.slug, scopeType: 'User' }),
    );
    await expect(
      scope.run(arranged.plugin.id, user, 'plugin-unit-handover-e2e', () =>
        reader.config(arranged.plugin.slug, arranged.plugin.id),
      ),
    ).rejects.toMatchObject({ code: 'PLUGIN_UNIT_NOT_SERVED', scopeType: 'User' });
  });
});
