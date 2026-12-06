import type { Plugin } from '@bge/database';
import { PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import request from 'supertest';
import { deferredRequest } from '../support/deferred-request';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readStagedShownRisks } from './consent-act-fixtures';
import { arrangeInventoryPlugin, INVENTORY_STAGING_ID } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import { pluginAbilitySlugsForHousehold, pluginAbilitySlugsForUser } from './plugin-ability-fixtures';
import { FIXTURE_ACT_ID, stagedUpdateColumns } from './plugin-row-fixtures';

/**
 * The criteria of #697 over HTTP: while the server's settings document
 * (`Plugin.config`) fails the active manifest's settings schema, the Server
 * unit reads `needs_configuration`, every household and user unit reads
 * `unavailable` and confers nothing, a conforming settings write cures all of
 * it, and the Server switch can be flipped in either state.
 *
 * Each settings part has its own schema (#581): the manifest's `server` part
 * judges the server's document and its `household` part judges every
 * household's. Here the household part admits any object, so each household's
 * document conforms whatever the server's does; only the server's differs, and
 * the units read the server's state, not their own.
 *
 * What these cannot show: that a restart neither loads the plugin nor marks it
 * load-failed. The api process loads at boot, before a spec arranges its
 * rows, so that criterion is pinned where a loader runs, in
 * `apps/gateway-coordinator-e2e`. Two more are pinned in unit specs, since no
 * plugin is loaded here: that a settings write to a loaded plugin records no
 * restart (`plugin-lifecycle.service.spec.ts`), and that a reinstall keeps the
 * server's document (`plugin-installer.service.spec.ts`).
 */
describe('server settings the active version rejects (#697)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PLUGINS_PATH = '/api/plugins';

  /** A schema the default `{}` fails: it requires `webhookUrl`. */
  const REQUIRING_SCHEMA = {
    type: 'object',
    properties: { webhookUrl: { type: 'string' } },
    required: ['webhookUrl'],
  };

  /** A schema no document can fail, for the version before an activation tightens it. */
  const ADMITTING_SCHEMA = { type: 'object' };

  /** A schema ajv cannot compile, so no settings write can cure it. */
  const UNUSABLE_SCHEMA = { type: 'no-such-type' };

  const CONFORMING = { webhookUrl: 'https://server.example.test/hook' };
  const HOUSEHOLD_DOCUMENT = { webhookUrl: 'https://household.example.test/hook' };

  /** REQUIRED at household scope. An allowlisted public read, which a household-scope consent may hold (#591). */
  const HOUSEHOLD_CHECK: Check = {
    slug: 'read:game:public',
    required: true,
    reason: { en: 'Lists the public games the household digest features.' },
    consentScope: 'household',
  };

  /** REQUIRED at user scope. An allowlisted public read, which a user-scope consent may hold (#591). */
  const USER_CHECK: Check = {
    slug: 'read:game_collection:public',
    required: true,
    reason: { en: 'Shows public collections in each member’s digest.' },
    consentScope: 'user',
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
    readonly householdId: string;

    /** Owns the household, and is the user whose unit is arranged. */
    readonly owner: SessionActor;

    readonly plugin: Plugin;
  }

  const decision = (pluginId: string, scopeType: PluginGrantScope, scopeId: string, permissionSlug: string) =>
    db.client.pluginGrant.create({
      data: {
        pluginId,
        scopeType,
        scopeId,
        permissionSlug,
        status: PluginGrantStatus.Granted,
        actId: FIXTURE_ACT_ID,
        decidedAt: new Date(),
        decidedRiskLevel: RiskLevel.Low,
      },
    });

  /**
   * A household-scope plugin whose server settings are `serverConfig`, with
   * all three units switched on and their decisions Granted: the server's own
   * required decision, the household's and the user's. `schema` is the
   * server part's; the household part admits any document, so the household's
   * own conforms and the settings the server holds are the only thing that can
   * keep a unit from serving (#697, #581).
   */
  const arrange = async (
    serverConfig: Record<string, unknown>,
    options: {
      readonly enabled?: boolean;
      readonly schema?: Record<string, unknown>;
    } = {},
  ): Promise<Arranged> => {
    const admin = await actors.admin();
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner });
    const plugin = await arrangeInventoryPlugin(db.client, {
      checks: [HOUSEHOLD_CHECK, USER_CHECK],
      manifest: {
        scope: 'household',
        config: {
          server: { schema: options.schema ?? REQUIRING_SCHEMA, secrets: [] },
          household: { schema: ADMITTING_SCHEMA, required: false, secrets: [] },
        },
      },
      row: { config: serverConfig, enabled: options.enabled ?? true },
    });

    await decision(plugin.id, PluginGrantScope.Server, '', `plugin|${plugin.slug}|manage:digest`);
    await decision(plugin.id, PluginGrantScope.Household, household.id, HOUSEHOLD_CHECK.slug);
    await decision(plugin.id, PluginGrantScope.User, owner.user.id, USER_CHECK.slug);
    await db.client.householdPlugin.create({
      data: { householdId: household.id, pluginId: plugin.id, enabled: true, config: HOUSEHOLD_DOCUMENT },
    });
    await db.client.userPlugin.create({ data: { userId: owner.user.id, pluginId: plugin.id, enabled: true } });

    return { admin, householdId: household.id, owner, plugin };
  };

  const serverUnit = async (arranged: Arranged) => {
    const response = await request(baseUrl)
      .get(`${PLUGINS_PATH}/${arranged.plugin.slug}`)
      .set(arranged.admin.headers)
      .expect(200);

    return response.body.plugin.unit;
  };

  const householdUnit = async (arranged: Arranged) => {
    const response = await request(baseUrl)
      .get(`/api/households/${arranged.householdId}/plugins?limit=100`)
      .set(arranged.owner.headers)
      .expect(200);

    return response.body.plugins.find((entry: { slug: string }) => entry.slug === arranged.plugin.slug)?.unit;
  };

  const userUnit = async (arranged: Arranged) => {
    const response = await request(baseUrl)
      .get('/api/users/me/plugins?limit=100')
      .set(arranged.owner.headers)
      .expect(200);

    return response.body.plugins.find((entry: { slug: string }) => entry.slug === arranged.plugin.slug)?.unit;
  };

  /** What the household's and the user's abilities hold for the plugin, as the ability read resolves them. */
  const abilities = async (arranged: Arranged) => ({
    household: await pluginAbilitySlugsForHousehold(db.client, arranged.plugin.id, arranged.householdId),
    user: await pluginAbilitySlugsForUser(db.client, arranged.plugin.id, arranged.owner.user.id),
  });

  /** Every unit serves, and the ability holds each decision: the control the empty ability below is read against. */
  const expectServing = async (arranged: Arranged) => {
    expect(await serverUnit(arranged)).toMatchObject({ state: 'on', dormancy: null });
    expect(await householdUnit(arranged)).toMatchObject({ enabled: true, state: 'on', dormancy: null });
    expect(await userUnit(arranged)).toMatchObject({ enabled: true, state: 'on', dormancy: null });
    expect(await abilities(arranged)).toEqual({ household: [HOUSEHOLD_CHECK.slug], user: [USER_CHECK.slug] });
  };

  /** Server needs settings, every household and user unit is unavailable, and none confers anything. */
  const expectServerSettingsRejected = async (arranged: Arranged) => {
    expect(await serverUnit(arranged)).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });
    expect(await householdUnit(arranged)).toMatchObject({
      enabled: true,
      state: 'unavailable',
      dormancy: 'unavailable',
    });
    expect(await userUnit(arranged)).toMatchObject({ enabled: true, state: 'unavailable', dormancy: 'unavailable' });
    expect(await abilities(arranged)).toEqual({ household: [], user: [] });
  };

  const patchSettings = (arranged: Arranged, config: unknown) =>
    request(baseUrl)
      .patch(`${PLUGINS_PATH}/${arranged.plugin.slug}/settings`)
      .set(arranged.admin.headers)
      .send({ config });

  const flip = (arranged: Arranged, action: 'disable' | 'enable') =>
    request(baseUrl).post(`${PLUGINS_PATH}/${arranged.plugin.slug}/${action}`).set(arranged.admin.headers).send({});

  const reload = (arranged: Arranged) => db.client.plugin.findUniqueOrThrow({ where: { id: arranged.plugin.id } });

  it('activation keeps Plugin.config, and the Server unit reads needs_configuration (#697)', async () => {
    // The document a server holds under a schema that admits anything, which
    // the version about to be activated rejects.
    const arranged = await arrange({}, { schema: ADMITTING_SCHEMA });
    const { admin, plugin } = arranged;
    const active = (await reload(arranged)).manifestJson as unknown as PluginManifest;
    const pending: PluginManifest = {
      ...active,
      version: '1.3.0',
      config: { ...active.config, server: { schema: REQUIRING_SCHEMA, secrets: [] } },
    };
    await db.client.plugin.update({
      where: { id: plugin.id },
      data: stagedUpdateColumns({ manifest: pending, sha256: 'b'.repeat(64), stagingId: INVENTORY_STAGING_ID }),
    });
    await expectServing(arranged);

    await deferredRequest(
      () => readStagedShownRisks(baseUrl, admin, plugin.slug),
      (shownRisks) =>
        request(baseUrl)
          .post(`${PLUGINS_PATH}/${plugin.slug}/update/approve`)
          .set(admin.headers)
          .send({ stagingId: INVENTORY_STAGING_ID, shownRisks }),
    ).expect(200);

    const row = await reload(arranged);
    expect(row.version).toBe('1.3.0');
    expect(row.config).toEqual({});
    await expectServerSettingsRejected(arranged);
  });

  it('every household and user unit reads unavailable with dormancy unavailable, and confers no ability (#697)', async () => {
    const arranged = await arrange(CONFORMING);
    const households = () => db.client.householdPlugin.findMany({ where: { pluginId: arranged.plugin.id } });
    const users = () => db.client.userPlugin.findMany({ where: { pluginId: arranged.plugin.id } });

    await expectServing(arranged);
    const householdRows = await households();
    const userRows = await users();

    // The server's document stops conforming; nothing else is written.
    await db.client.plugin.update({ where: { id: arranged.plugin.id }, data: { config: { webhookUrl: 42 } } });

    await expectServerSettingsRejected(arranged);
    // Dormancy is read, not stored: the units' own rows are as they were.
    expect(await households()).toEqual(householdRows);
    expect(await users()).toEqual(userRows);
  });

  it('a conforming settings write cures it and sets restart required when the plugin is not loaded (#697)', async () => {
    const arranged = await arrange({});

    await expectServerSettingsRejected(arranged);
    expect((await reload(arranged)).restartRequired).toBe(false);

    // A write the schema still rejects cures nothing and asks for no restart.
    await patchSettings(arranged, { webhookUrl: 42 }).expect(422);
    expect((await reload(arranged)).restartRequired).toBe(false);
    await expectServerSettingsRejected(arranged);

    await patchSettings(arranged, CONFORMING).expect(200);

    // No plugin is loaded in api-e2e (no artifact, no load record), so the
    // cure to a switched-on plugin records a restart.
    const row = await reload(arranged);
    expect(row.config).toEqual(CONFORMING);
    expect(row.restartRequired).toBe(true);
    await expectServing(arranged);
  });

  it('a conforming settings write to a plugin that is switched off sets no restart required (#697)', async () => {
    const arranged = await arrange({}, { enabled: false });

    await patchSettings(arranged, CONFORMING).expect(200);

    const row = await reload(arranged);
    expect(row.config).toEqual(CONFORMING);
    expect(row.restartRequired).toBe(false);
  });

  it('the Server switch can be flipped in either state (#697)', async () => {
    const arranged = await arrange({});

    // While the settings fail: off and on again, each refused by nothing. The
    // read still says why a switch-on would not serve.
    await flip(arranged, 'disable').expect(200);
    expect((await reload(arranged)).enabled).toBe(false);
    expect(await serverUnit(arranged)).toMatchObject({ state: 'off', dormancy: 'needs_configuration' });

    await flip(arranged, 'enable').expect(200);
    expect((await reload(arranged)).enabled).toBe(true);
    expect(await serverUnit(arranged)).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });

    // Once they conform, the same flips hold.
    await patchSettings(arranged, CONFORMING).expect(200);
    await flip(arranged, 'disable').expect(200);
    expect((await reload(arranged)).enabled).toBe(false);
    expect(await serverUnit(arranged)).toMatchObject({ state: 'off', dormancy: null });

    await flip(arranged, 'enable').expect(200);
    expect((await reload(arranged)).enabled).toBe(true);
    expect(await serverUnit(arranged)).toMatchObject({ state: 'on', dormancy: null });
  });

  it('under a settings schema that cannot be used, every unit reads unavailable (#697)', async () => {
    // Settings the usable schema would accept, so it is the schema alone that
    // fails them, and no write can cure it.
    const arranged = await arrange(CONFORMING, { schema: UNUSABLE_SCHEMA });
    // The control: the same arrangement under a usable schema serves, so the
    // empty ability below is the schema's.
    const control = await arrange(CONFORMING);
    await expectServing(control);

    expect(await serverUnit(arranged)).toMatchObject({ state: 'unavailable', dormancy: 'unavailable' });
    expect(await householdUnit(arranged)).toMatchObject({
      enabled: true,
      state: 'unavailable',
      dormancy: 'unavailable',
    });
    expect(await userUnit(arranged)).toMatchObject({ enabled: true, state: 'unavailable', dormancy: 'unavailable' });
    expect(await abilities(arranged)).toEqual({ household: [], user: [] });
  });
});
