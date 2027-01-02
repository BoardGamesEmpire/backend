import type { Plugin } from '@bge/database';
import { PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import { PluginConfigUpdatedEvent, PluginUnitSwitchedOnEvent } from '@bge/plugin';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readConsentSurface, sendSwitchOn, switchOnBody } from './consent-act-fixtures';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import { FIXTURE_ACT_ID } from './plugin-row-fixtures';

/**
 * Plugin secrets over HTTP (#581): the server settings PATCH, the household
 * settings PATCH and the household switch-on take `secrets` beside `config`.
 * Each refuses an undeclared name or a value that is not a non-empty string
 * of at most 4096 characters with a 422 whose issues name the secret
 * (`secrets.<name>`), and answers with each declared secret's status beside
 * the `config` it shows. No response body, event payload or audit row carries
 * a value: the audit rows are read back from `audit_logs` to show it.
 */
describe('plugin secrets over HTTP (#581)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PLUGINS_PATH = '/api/plugins';

  /** How long the audit listener may take to write its row after the request has answered. */
  const AUDIT_ROW_LANDS_MS = 5_000;

  /** REQUIRED at household scope. An allowlisted public read, which a household-scope consent may hold (#591). */
  const HOUSEHOLD_CHECK: Check = {
    slug: 'read:game:public',
    required: true,
    reason: { en: 'Lists the public games the household digest features.' },
    consentScope: 'household',
  };

  /**
   * The server part declares two optional secrets, so the server's settings
   * conform whatever is set and a household can switch on; the household
   * part requires `token`, so a household switch-on is admitted only with it.
   */
  const SETTINGS: PluginManifest['config'] = {
    server: {
      schema: { type: 'object', properties: { retries: { type: 'number' } } },
      secrets: [
        { name: 'apiKey', label: { en: 'API key', de: 'API-Schlüssel' }, required: false },
        { name: 'webhookUrl', label: 'Webhook URL', description: 'Where events are sent', required: false },
      ],
    },
    household: {
      schema: { type: 'object', properties: { digestDay: { type: 'string' } } },
      required: false,
      secrets: [{ name: 'token', label: 'Token', required: true }],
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

  /** A value no other row or body can hold, so finding it anywhere is this test's leak. */
  const secretValue = (): string => `secret-value-${randomUUID()}`;

  interface Arranged {
    readonly admin: SessionActor;
    readonly householdId: string;

    /** Owns the household, so may switch the plugin on for it and write its settings. */
    readonly owner: SessionActor;

    readonly plugin: Plugin;
  }

  /** A household-scope plugin, its server consent given, whose household has not switched it on yet. */
  const arrange = async (
    config: PluginManifest['config'] = SETTINGS,
    members: Parameters<Actors['householdWithMembers']>[0]['members'] = [],
  ): Promise<Arranged> => {
    const admin = await actors.admin();
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner, members });
    const plugin = await arrangeInventoryPlugin(db.client, {
      checks: [HOUSEHOLD_CHECK],
      manifest: { scope: 'household', config },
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

    return { admin, householdId: household.id, owner, plugin };
  };

  const patchServerSettings = (arranged: Arranged, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${PLUGINS_PATH}/${arranged.plugin.slug}/settings`).set(arranged.admin.headers).send(body);

  const patchHouseholdSettings = (arranged: Arranged, body: Record<string, unknown>) =>
    request(baseUrl)
      .patch(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/settings`)
      .set(arranged.owner.headers)
      .send(body);

  /**
   * The household's switch-on, granting its required permission, with
   * whatever settings `extra` sends, answered with `status`.
   */
  const switchOnHousehold = async (arranged: Arranged, status: number, extra: Record<string, unknown> = {}) => {
    const unit = { householdId: arranged.householdId };
    const surface = await readConsentSurface(baseUrl, arranged.owner, unit, arranged.plugin.slug);
    const body = switchOnBody(surface, { [HOUSEHOLD_CHECK.slug]: PluginGrantStatus.Granted });

    return sendSwitchOn(baseUrl, arranged.owner, unit, arranged.plugin.slug, { ...body, ...extra }).expect(status);
  };

  /** The audit row the event recorded for `subjectId`, once the audit listener has written it. */
  const auditRowOf = (event: string, subjectId: string) =>
    pollUntil(
      async () => {
        const rows = await db.client.auditLog.findMany({ where: { event, subjectId } });

        return rows.length > 0 ? rows : undefined;
      },
      { description: `the '${event}' audit row of ${subjectId}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

  const ISO_TIME = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  it('PATCH { secrets: { apiKey: 5 } } is a 422 with secret-not-string (#581)', async () => {
    const arranged = await arrange();

    const response = await patchServerSettings(arranged, { secrets: { apiKey: 5 } }).expect(422);

    expect(response.body.code).toBe('PLUGIN_CONFIG_VALIDATION');
    expect(response.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.apiKey', keyword: 'secret-not-string' }),
    ]);
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
  });

  it('an undeclared secret name is a 422 with secret-undeclared (#581)', async () => {
    const arranged = await arrange();
    await switchOnHousehold(arranged, 200, { secrets: { token: secretValue() } });

    const server = await patchServerSettings(arranged, { secrets: { token: 'not-the-servers' } }).expect(422);
    const household = await patchHouseholdSettings(arranged, { secrets: { apiKey: 'not-the-households' } }).expect(422);

    // Each part declares its own secrets: the household's `token` is no
    // secret of the server's, and the server's `apiKey` none of the household's.
    expect(server.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.token', keyword: 'secret-undeclared' }),
    ]);
    expect(household.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.apiKey', keyword: 'secret-undeclared' }),
    ]);
  });

  it('refuses an empty or an oversized value with the document issues in one 422, writing nothing (#581)', async () => {
    const arranged = await arrange();

    const response = await patchServerSettings(arranged, {
      config: { retries: 'many' },
      secrets: { apiKey: '', webhookUrl: 'x'.repeat(4097) },
    }).expect(422);

    expect(response.body.issues.map(({ path, keyword }: { keyword: string; path: string }) => [path, keyword])).toEqual(
      [
        ['/retries', 'type'],
        ['secrets.apiKey', 'secret-empty'],
        ['secrets.webhookUrl', 'secret-too-long'],
      ],
    );
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
  });

  // A settings write can replace a required secret but never take it away:
  // a 200 that cleared it would leave the unit unable to serve (#581).
  it('a clear of a required secret is a 422 with secret-required-clear, and the secret stays set (#581)', async () => {
    const arranged = await arrange();
    await switchOnHousehold(arranged, 200, { secrets: { token: secretValue() } });

    const response = await patchHouseholdSettings(arranged, { secrets: { token: null } }).expect(422);

    expect(response.body.code).toBe('PLUGIN_CONFIG_VALIDATION');
    expect(response.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.token', keyword: 'secret-required-clear' }),
    ]);
    expect(
      await db.client.pluginSecret.count({
        where: { pluginId: arranged.plugin.id, householdId: arranged.householdId, name: 'token' },
      }),
    ).toBe(1);
  });

  it('a body with neither config nor secrets is a 400 (#581)', async () => {
    const arranged = await arrange();

    await patchServerSettings(arranged, {}).expect(400);
  });

  it('no refusal echoes a sent value: a secrets map sent as a string is a 400, an undeclared name a 422 (#581)', async () => {
    const arranged = await arrange();
    const asString = secretValue();
    const undeclared = secretValue();

    const notAMap = await patchServerSettings(arranged, { secrets: asString }).expect(400);
    const notDeclared = await patchServerSettings(arranged, { secrets: { token: undeclared } }).expect(422);

    expect(JSON.stringify(notAMap.body)).not.toContain(asString);
    expect(notDeclared.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.token', keyword: 'secret-undeclared' }),
    ]);
    expect(JSON.stringify(notDeclared.body)).not.toContain(undeclared);
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
  });

  it('a switch answers with the secret status inside the row it returns, never a value (#581)', async () => {
    const arranged = await arrange();
    const apiKey = secretValue();
    const token = secretValue();
    await patchServerSettings(arranged, { secrets: { apiKey } }).expect(200);
    await switchOnHousehold(arranged, 200, { secrets: { token } });

    const serverOff = await request(baseUrl)
      .post(`${PLUGINS_PATH}/${arranged.plugin.slug}/disable`)
      .set(arranged.admin.headers)
      .send({})
      .expect(200);
    const householdOff = await request(baseUrl)
      .post(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/disable`)
      .set(arranged.owner.headers)
      .send({})
      .expect(200);

    expect(serverOff.body.plugin.secrets).toEqual([
      { name: 'apiKey', set: true, updatedAt: ISO_TIME },
      { name: 'webhookUrl', set: false, updatedAt: null },
    ]);
    expect(householdOff.body.unit).toEqual(
      expect.objectContaining({ enabled: false, secrets: [{ name: 'token', set: true, updatedAt: ISO_TIME }] }),
    );
    expect(JSON.stringify(serverOff.body)).not.toContain(apiKey);
    expect(JSON.stringify(householdOff.body)).not.toContain(token);
  });

  it('the response lists secret status and no response body contains the value (#581)', async () => {
    const arranged = await arrange();
    const apiKey = secretValue();
    const token = secretValue();
    const rotated = secretValue();

    const server = await patchServerSettings(arranged, { secrets: { apiKey } }).expect(200);
    expect(server.body.plugin.secrets).toEqual([
      { name: 'apiKey', set: true, updatedAt: ISO_TIME },
      { name: 'webhookUrl', set: false, updatedAt: null },
    ]);
    expect(JSON.stringify(server.body)).not.toContain(apiKey);

    const switchedOn = await switchOnHousehold(arranged, 200, { secrets: { token } });
    expect(switchedOn.body.unit.secrets).toEqual([{ name: 'token', set: true, updatedAt: ISO_TIME }]);
    expect(JSON.stringify(switchedOn.body)).not.toContain(token);

    const household = await patchHouseholdSettings(arranged, {
      config: { digestDay: 'monday' },
      secrets: { token: rotated },
    }).expect(200);
    expect(household.body.unit).toEqual(
      expect.objectContaining({
        config: { digestDay: 'monday' },
        secrets: [{ name: 'token', set: true, updatedAt: ISO_TIME }],
      }),
    );
    expect(JSON.stringify(household.body)).not.toContain(rotated);

    // Stored encrypted: no row holds a value as sent.
    const stored = await db.client.pluginSecret.findMany({ where: { pluginId: arranged.plugin.id } });
    expect(stored.map(({ name }) => name).sort()).toEqual(['apiKey', 'token']);
    for (const value of [apiKey, token, rotated]) {
      expect(JSON.stringify(stored)).not.toContain(value);
    }
  });

  it('a household switch-on is admitted once it sends the required secret, and refused without it (#581)', async () => {
    const arranged = await arrange();

    const refused = await switchOnHousehold(arranged, 409);
    expect(refused.body.code).toBe('PLUGIN_UNIT_CONFIG_REQUIRED');
    expect(refused.body.issues).toEqual([
      expect.objectContaining({
        path: 'secrets.token',
        keyword: 'secret-required',
        message: "The secret 'token' is required and isn't set.",
      }),
    ]);
    expect(refused.text).not.toContain('__i18nMessage');

    const admitted = await switchOnHousehold(arranged, 200, { secrets: { token: secretValue() } });
    expect(admitted.body.unit).toEqual(expect.objectContaining({ enabled: true }));
  });

  it('the audit row of a secret write holds the name and time, never the value (#581)', async () => {
    const arranged = await arrange();
    const apiKey = secretValue();
    const token = secretValue();
    const rotated = secretValue();

    await patchServerSettings(arranged, { secrets: { apiKey } }).expect(200);
    const switchedOn = await switchOnHousehold(arranged, 200, { secrets: { token } });
    await patchHouseholdSettings(arranged, { secrets: { token: rotated } }).expect(200);
    const unitId: string = switchedOn.body.unit.id;

    const [serverRow] = await auditRowOf(PluginConfigUpdatedEvent.eventName, arranged.plugin.id);
    expect(serverRow.payload).toEqual({
      before: expect.objectContaining({ secrets: {} }),
      after: expect.objectContaining({ secrets: { apiKey: ISO_TIME } }),
    });

    // The switch-on records its write on its own event, the household's
    // settings PATCH on the settings event: both name the secret and its time.
    const [switchOnRow] = await auditRowOf(PluginUnitSwitchedOnEvent.eventName, unitId);
    expect(switchOnRow.payload).toEqual(
      expect.objectContaining({ after: expect.objectContaining({ secrets: { token: ISO_TIME } }) }),
    );
    const [householdRow] = await auditRowOf(PluginConfigUpdatedEvent.eventName, unitId);
    expect(householdRow.payload).toEqual({
      before: expect.objectContaining({ secrets: { token: ISO_TIME } }),
      after: expect.objectContaining({ secrets: { token: ISO_TIME } }),
    });

    // Nor does any other row of the log hold a value.
    const log = JSON.stringify(await db.client.auditLog.findMany());
    for (const value of [apiKey, token, rotated]) {
      expect(log).not.toContain(value);
    }
  });

  /**
   * The plugin's stored manifest with its settings sections replaced: what a
   * later version that declares other secrets leaves behind. It rewrites
   * `manifestJson` directly, which stands in for an activation because no
   * activation, install or update path touches `plugin_secrets` rows (the
   * update and installer unit specs pin that).
   */
  const declareSettings = async (plugin: Plugin, config: PluginManifest['config']): Promise<void> => {
    const stored = await db.client.plugin.findUniqueOrThrow({
      where: { id: plugin.id },
      select: { manifestJson: true },
    });
    await db.client.plugin.update({
      where: { id: plugin.id },
      data: { manifestJson: { ...(stored.manifestJson as Record<string, unknown>), config } as never },
    });
  };

  const disableServer = (arranged: Arranged) =>
    request(baseUrl).post(`${PLUGINS_PATH}/${arranged.plugin.slug}/disable`).set(arranged.admin.headers).send({});

  const disableHousehold = (arranged: Arranged) =>
    request(baseUrl)
      .post(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/disable`)
      .set(arranged.owner.headers)
      .send({});

  const readFeatureState = (arranged: Arranged) =>
    request(baseUrl)
      .get(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/features`)
      .set(arranged.owner.headers)
      .expect(200);

  it('a secret the new version stops declaring is not listed or counted, and comes back when a later version declares it again (#581)', async () => {
    const arranged = await arrange();
    await patchServerSettings(arranged, { secrets: { apiKey: secretValue() } }).expect(200);
    const switchedOn = await switchOnHousehold(arranged, 200, { secrets: { token: secretValue() } });
    const tokenSetAt = switchedOn.body.unit.secrets[0].updatedAt;
    const before = await disableServer(arranged).expect(200);
    const apiKeyStatus = { name: 'apiKey', set: true, updatedAt: ISO_TIME };
    expect(before.body.plugin.secrets).toEqual([apiKeyStatus, { name: 'webhookUrl', set: false, updatedAt: null }]);
    const apiKeySetAt = before.body.plugin.secrets[0].updatedAt;

    // A later version drops `apiKey` from the server part and requires a
    // different household secret than the one stored.
    await declareSettings(arranged.plugin, {
      server: {
        schema: SETTINGS.server?.schema ?? {},
        secrets: [{ name: 'webhookUrl', label: 'Webhook URL', required: false }],
      },
      household: {
        schema: SETTINGS.household?.schema ?? {},
        required: false,
        secrets: [{ name: 'otherToken', label: 'Other token', required: true }],
      },
    } as PluginManifest['config']);

    const withheld = await disableServer(arranged).expect(200);
    expect(withheld.body.plugin.secrets).toEqual([{ name: 'webhookUrl', set: false, updatedAt: null }]);
    const householdWithheld = await disableHousehold(arranged).expect(200);
    expect(householdWithheld.body.unit.secrets).toEqual([{ name: 'otherToken', set: false, updatedAt: null }]);
    // The stored `token` does not satisfy the new requirement: it is not counted.
    expect((await readFeatureState(arranged)).body.featureState).toMatchObject({ dormancy: 'needs_configuration' });
    // Withheld, not deleted: the rows stay, and the withheld name is not the caller's to write.
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(2);
    const refused = await patchServerSettings(arranged, { secrets: { apiKey: null } }).expect(422);
    expect(refused.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.apiKey', keyword: 'secret-undeclared' }),
    ]);

    // A version that declares both again finds them as they were left.
    await declareSettings(arranged.plugin, SETTINGS);

    const restored = await disableServer(arranged).expect(200);
    expect(restored.body.plugin.secrets).toEqual([
      { name: 'apiKey', set: true, updatedAt: apiKeySetAt },
      { name: 'webhookUrl', set: false, updatedAt: null },
    ]);
    const householdRestored = await disableHousehold(arranged).expect(200);
    expect(householdRestored.body.unit.secrets).toEqual([{ name: 'token', set: true, updatedAt: tokenSetAt }]);
    expect((await readFeatureState(arranged)).body.featureState).toMatchObject({ dormancy: null });
  });

  it("every uninstall deletes the plugin's secrets, and a purge also resets the server's settings (#581)", async () => {
    const plain = await arrange();
    await patchServerSettings(plain, { config: { retries: 3 }, secrets: { apiKey: secretValue() } }).expect(200);
    await switchOnHousehold(plain, 200, { secrets: { token: secretValue() } });
    expect(await db.client.pluginSecret.count({ where: { pluginId: plain.plugin.id } })).toBe(2);

    const uninstalled = await request(baseUrl)
      .post(`${PLUGINS_PATH}/${plain.plugin.slug}/uninstall`)
      .set(plain.admin.headers)
      .send({})
      .expect(200);

    // Settings kept for a reinstall, secrets gone, and the response says so.
    expect(await db.client.pluginSecret.count({ where: { pluginId: plain.plugin.id } })).toBe(0);
    expect(uninstalled.body.plugin.config).toEqual({ retries: 3 });
    expect(uninstalled.body.plugin.secrets).toEqual([
      { name: 'apiKey', set: false, updatedAt: null },
      { name: 'webhookUrl', set: false, updatedAt: null },
    ]);

    const purged = await arrange();
    await patchServerSettings(purged, { config: { retries: 3 }, secrets: { apiKey: secretValue() } }).expect(200);
    await switchOnHousehold(purged, 200, { secrets: { token: secretValue() } });

    const purgedResponse = await request(baseUrl)
      .post(`${PLUGINS_PATH}/${purged.plugin.slug}/uninstall`)
      .set(purged.admin.headers)
      .send({ purgeData: true })
      .expect(200);

    expect(await db.client.pluginSecret.count({ where: { pluginId: purged.plugin.id } })).toBe(0);
    expect(purgedResponse.body.plugin.config).toEqual({});
    expect(await db.client.householdPlugin.count({ where: { pluginId: purged.plugin.id } })).toBe(0);
  });

  it('secrets sent to a settings part the plugin manifest leaves out are refused before anything is written (#581)', async () => {
    const arranged = await arrange({ server: undefined, household: SETTINGS.household });

    const response = await patchServerSettings(arranged, { secrets: { apiKey: secretValue() } }).expect(422);

    expect(response.body.code).toBe('PLUGIN_SETTINGS_UNDECLARED');
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
  });

  // A required household part asks a first switch-on for a settings document,
  // and secrets sent without one don't stand in for it (#581). The refusal
  // says so, rather than answering an empty list of things to fix.
  it('a first switch-on that sends only secrets to a required household part is refused as needing a document (#581)', async () => {
    const household = SETTINGS.household;

    if (household === undefined) {
      throw new Error('SETTINGS declares a household part');
    }

    const arranged = await arrange({ server: SETTINGS.server, household: { ...household, required: true } });

    const refused = await switchOnHousehold(arranged, 409, { secrets: { token: secretValue() } });

    expect(refused.body).toMatchObject({ code: 'PLUGIN_UNIT_CONFIG_REQUIRED', documentRequired: true, issues: [] });
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);

    // The control: the same switch-on bringing a document is admitted.
    await switchOnHousehold(arranged, 200, { config: {}, secrets: { token: secretValue() } });
  });

  describe('the settings reads (#581)', () => {
    const readServerSettings = (arranged: Arranged, as: SessionActor = arranged.admin) =>
      request(baseUrl).get(`${PLUGINS_PATH}/${arranged.plugin.slug}/settings`).set(as.headers);

    const readHouseholdSettings = (arranged: Arranged, as: SessionActor = arranged.owner, householdId?: string) =>
      request(baseUrl)
        .get(`/api/households/${householdId ?? arranged.householdId}/plugins/${arranged.plugin.slug}/settings`)
        .set(as.headers);

    // A household admin never receives the plugin manifest, so the read
    // carries what a settings form is drawn from: the part's schema, its
    // `required`, and each secret's declaration beside its status (#581).
    it('GET settings returns the schema, the document and each secret with its status, never a value (#581)', async () => {
      const arranged = await arrange();
      const apiKey = secretValue();
      const token = secretValue();
      await patchServerSettings(arranged, { config: { retries: 2 }, secrets: { apiKey } }).expect(200);
      await switchOnHousehold(arranged, 200, { secrets: { token } });
      await patchHouseholdSettings(arranged, { config: { digestDay: 'monday' } }).expect(200);

      const server = await readServerSettings(arranged).expect(200);
      const household = await readHouseholdSettings(arranged).expect(200);

      expect(server.body).toEqual({
        schema: SETTINGS.server?.schema,
        config: { retries: 2 },
        outboundHosts: ['api.example.com'],
        secrets: [
          { name: 'apiKey', label: 'API key', description: null, required: false, set: true, updatedAt: ISO_TIME },
          {
            name: 'webhookUrl',
            label: 'Webhook URL',
            description: 'Where events are sent',
            required: false,
            set: false,
            updatedAt: null,
          },
        ],
      });
      expect(household.body).toEqual({
        schema: SETTINGS.household?.schema,
        required: false,
        config: { digestDay: 'monday' },
        secrets: [{ name: 'token', label: 'Token', description: null, required: true, set: true, updatedAt: ISO_TIME }],
      });
      expect(JSON.stringify(server.body)).not.toContain(apiKey);
      expect(JSON.stringify(household.body)).not.toContain(token);
    });

    // The e2e server ships `en` alone, so no request reaches the read with
    // `de` though the manifest has a German label; the service spec proves a
    // supported locale picks it. What e2e pins is that an unsupported tag
    // falls back to the default label rather than failing or emptying it.
    it('labels each secret in the default language for a locale the server does not ship (#581)', async () => {
      const arranged = await arrange();

      const read = await readServerSettings(arranged).set('Accept-Language', 'de').expect(200);

      expect(read.body.secrets.map((secret: { label: string }) => secret.label)).toEqual(['API key', 'Webhook URL']);
    });

    it('the household read keeps answering what a switched-off unit kept, and an empty document before any switch-on (#581)', async () => {
      const arranged = await arrange();

      const before = await readHouseholdSettings(arranged).expect(200);
      expect(before.body).toMatchObject({ config: {}, secrets: [{ name: 'token', set: false, updatedAt: null }] });

      await switchOnHousehold(arranged, 200, { config: { digestDay: 'friday' }, secrets: { token: secretValue() } });
      await request(baseUrl)
        .post(`/api/households/${arranged.householdId}/plugins/${arranged.plugin.slug}/disable`)
        .set(arranged.owner.headers)
        .send({})
        .expect(200);

      const after = await readHouseholdSettings(arranged).expect(200);
      expect(after.body).toMatchObject({
        config: { digestDay: 'friday' },
        secrets: [{ name: 'token', set: true, updatedAt: ISO_TIME }],
      });
    });

    it('a household admin of another household is refused (#581)', async () => {
      const arranged = await arrange();
      const otherOwner = await actors.user();
      const { household: other } = await actors.householdWithMembers({ owner: otherOwner });
      await switchOnHousehold(arranged, 200, { secrets: { token: secretValue() } });

      // The other household's owner manages plugins there, and reads nothing here.
      await readHouseholdSettings(arranged, otherOwner).expect(403);
      await readHouseholdSettings(arranged, otherOwner, other.id).expect(200);
    });

    it('a member who is not a household admin is refused (#581)', async () => {
      const member = await actors.user();
      const arranged = await arrange(SETTINGS, [{ actor: member, role: 'HouseholdMember' }]);

      await readHouseholdSettings(arranged, member).expect(403);
    });

    it('a user who is not a server admin is refused the server read (#581)', async () => {
      const arranged = await arrange();

      await readServerSettings(arranged, arranged.owner).expect(403);
    });

    it('an unknown plugin is a 404 and an uninstalled one a 410, as the write answers (#581)', async () => {
      const arranged = await arrange();

      await request(baseUrl).get(`${PLUGINS_PATH}/e2e.no-such-plugin/settings`).set(arranged.admin.headers).expect(404);
      await request(baseUrl)
        .get(`/api/households/${arranged.householdId}/plugins/e2e.no-such-plugin/settings`)
        .set(arranged.owner.headers)
        .expect(404);

      await request(baseUrl)
        .post(`${PLUGINS_PATH}/${arranged.plugin.slug}/uninstall`)
        .set(arranged.admin.headers)
        .send({})
        .expect(200);

      await readServerSettings(arranged).expect(410);
      await readHouseholdSettings(arranged).expect(410);
    });

    it('a plugin whose manifest leaves a settings part out is a 422 for that part, as the write answers (#581)', async () => {
      const arranged = await arrange({ server: SETTINGS.server });
      const noServer = await arrange({ household: SETTINGS.household, server: undefined });

      const household = await readHouseholdSettings(arranged).expect(422);
      const server = await readServerSettings(noServer).expect(422);

      expect(household.body.code).toBe('PLUGIN_SETTINGS_UNDECLARED');
      expect(server.body.code).toBe('PLUGIN_SETTINGS_UNDECLARED');
    });
  });
});
