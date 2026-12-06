import type { Plugin } from '@bge/database';
import { PluginGrantScope, PluginGrantStatus, PluginLifecycleEventType, ResourceType, RiskLevel } from '@bge/database';
import { PluginConfigUpdatedEvent, PluginUnitSwitchedOnEvent } from '@bge/plugin';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readConsentSurface, sendSwitchOn, switchOnBody } from './consent-act-fixtures';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import { pluginAbilitySlugsForUser } from './plugin-ability-fixtures';
import { FIXTURE_ACT_ID } from './plugin-row-fixtures';

/**
 * A user's own plugin settings over HTTP (#228): the settings PATCH and read
 * at `/api/users/me/plugins/:slug/settings`, and the user's switch-on taking
 * `config` and `secrets` beside its answers, judged by the manifest's `user`
 * part as a household's are by its `household` part. A user's settings decide
 * whether their unit serves, at every reader: a document the user part
 * rejects reads `needs_configuration` and confers nothing. No response body,
 * event payload or audit row carries a secret's value: the audit rows are read
 * back from `audit_logs` to show it.
 */
describe("a user's plugin settings over HTTP (#228)", () => {
  const baseUrl = requireBaseUrl(process.env);
  const USER_PLUGINS_PATH = '/api/users/me/plugins';

  /** How long the audit and lifecycle listeners may take to write their rows after the request has answered. */
  const ROW_LANDS_MS = 5_000;

  /** REQUIRED at user scope. An allowlisted public read, which a user-scope consent may hold (#591). */
  const USER_CHECK: Check = {
    slug: 'read:game_collection:public',
    required: true,
    reason: { en: 'Shows public collections in each member’s digest.' },
    consentScope: 'user',
  };

  /** The user part types digestDay as a string and requires the `personalToken` secret. */
  const USER_SCHEMA = { type: 'object', properties: { digestDay: { type: 'string' } } };

  const SETTINGS: PluginManifest['config'] = {
    server: { schema: { type: 'object' }, secrets: [] },
    user: {
      schema: USER_SCHEMA,
      required: false,
      secrets: [
        { name: 'personalToken', label: 'Personal token', required: true },
        { name: 'calendarKey', label: 'Calendar key', description: 'Reads your calendar', required: false },
      ],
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
    readonly plugin: Plugin;

    /** Has not switched the plugin on yet. */
    readonly user: SessionActor;
  }

  /** A household-scope plugin, its server consent given, with a user part and a required user-scope check. */
  const arrange = async (config: PluginManifest['config'] = SETTINGS): Promise<Arranged> => {
    const user = await actors.user();
    const plugin = await arrangeInventoryPlugin(db.client, {
      checks: [USER_CHECK],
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

    return { plugin, user };
  };

  /** The user's switch-on, granting the required permission, with whatever settings `extra` sends. */
  const switchOn = async (arranged: Arranged, status: number, extra: Record<string, unknown> = {}) => {
    const surface = await readConsentSurface(baseUrl, arranged.user, 'me', arranged.plugin.slug);
    const body = switchOnBody(surface, { [USER_CHECK.slug]: PluginGrantStatus.Granted });

    return sendSwitchOn(baseUrl, arranged.user, 'me', arranged.plugin.slug, { ...body, ...extra }).expect(status);
  };

  /** The settings PATCH as `caller`: the arranged user unless another is named. */
  const patchSettings = (arranged: Arranged, body: Record<string, unknown>, caller: Caller = arranged.user) =>
    request(baseUrl).patch(`${USER_PLUGINS_PATH}/${arranged.plugin.slug}/settings`).set(caller.headers).send(body);

  /** The settings read as `caller`: the arranged user unless another is named. */
  const readSettings = (arranged: Arranged, caller: Caller = arranged.user) =>
    request(baseUrl).get(`${USER_PLUGINS_PATH}/${arranged.plugin.slug}/settings`).set(caller.headers);

  /** The user's own unit as their plugin list reads it. */
  const userUnit = async (arranged: Arranged) => {
    const response = await request(baseUrl)
      .get(`${USER_PLUGINS_PATH}?limit=100`)
      .set(arranged.user.headers)
      .expect(200);

    return response.body.plugins.find((entry: { slug: string }) => entry.slug === arranged.plugin.slug)?.unit;
  };

  /** The audit row the event recorded for `subjectId`, once the audit listener has written it. */
  const auditRowOf = (event: string, subjectId: string) =>
    pollUntil(
      async () => {
        const rows = await db.client.auditLog.findMany({ where: { event, subjectId } });

        return rows.length > 0 ? rows : undefined;
      },
      { description: `the '${event}' audit row of ${subjectId}`, timeoutMs: ROW_LANDS_MS },
    );

  const ISO_TIME = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  it('the user settings PATCH and switch-on carry secrets, and no response or audit row holds a value (#228)', async () => {
    const arranged = await arrange();
    const token = secretValue();
    const rotated = secretValue();
    const calendarKey = secretValue();

    // The user part requires `personalToken`, so the switch-on is admitted only with it.
    const refused = await switchOn(arranged, 409);
    expect(refused.body.code).toBe('PLUGIN_UNIT_CONFIG_REQUIRED');
    expect(refused.body.issues).toEqual([
      expect.objectContaining({ path: 'secrets.personalToken', keyword: 'secret-required' }),
    ]);

    const switchedOn = await switchOn(arranged, 200, {
      config: { digestDay: 'monday' },
      secrets: { personalToken: token },
    });
    expect(switchedOn.body.unit).toEqual(
      expect.objectContaining({
        enabled: true,
        config: { digestDay: 'monday' },
        secrets: [
          { name: 'personalToken', set: true, updatedAt: ISO_TIME },
          { name: 'calendarKey', set: false, updatedAt: null },
        ],
      }),
    );
    expect(JSON.stringify(switchedOn.body)).not.toContain(token);
    const unitId: string = switchedOn.body.unit.id;

    const patched = await patchSettings(arranged, {
      config: { digestDay: 'friday' },
      secrets: { personalToken: rotated, calendarKey },
    }).expect(200);
    expect(patched.body.unit).toEqual(
      expect.objectContaining({
        id: unitId,
        config: { digestDay: 'friday' },
        secrets: [
          { name: 'personalToken', set: true, updatedAt: ISO_TIME },
          { name: 'calendarKey', set: true, updatedAt: ISO_TIME },
        ],
      }),
    );
    expect(JSON.stringify(patched.body)).not.toContain(rotated);
    expect(JSON.stringify(patched.body)).not.toContain(calendarKey);

    // The read carries what a form needs to draw itself, and no value.
    const read = await readSettings(arranged).expect(200);
    expect(read.body).toEqual({
      schema: USER_SCHEMA,
      required: false,
      config: { digestDay: 'friday' },
      secrets: [
        {
          name: 'personalToken',
          label: 'Personal token',
          description: null,
          required: true,
          set: true,
          updatedAt: ISO_TIME,
        },
        {
          name: 'calendarKey',
          label: 'Calendar key',
          description: 'Reads your calendar',
          required: false,
          set: true,
          updatedAt: ISO_TIME,
        },
      ],
    });

    // Stored under the user's own unit, encrypted: no row holds a value as sent.
    const stored = await db.client.pluginSecret.findMany({ where: { pluginId: arranged.plugin.id } });
    expect(stored.map(({ name, scopeType, scopeId }) => [name, scopeType, scopeId]).sort()).toEqual([
      ['calendarKey', PluginGrantScope.User, arranged.user.user.id],
      ['personalToken', PluginGrantScope.User, arranged.user.user.id],
    ]);
    for (const value of [token, rotated, calendarKey]) {
      expect(JSON.stringify(stored)).not.toContain(value);
    }

    // The switch-on records its write on its own event, the settings PATCH on
    // the settings event: both name each secret and its time, never its value.
    const [switchOnRow] = await auditRowOf(PluginUnitSwitchedOnEvent.eventName, unitId);
    expect(switchOnRow.payload).toEqual(
      expect.objectContaining({
        after: expect.objectContaining({ config: { digestDay: 'monday' }, secrets: { personalToken: ISO_TIME } }),
      }),
    );
    const [settingsRow] = await auditRowOf(PluginConfigUpdatedEvent.eventName, unitId);
    expect(settingsRow.payload).toEqual({
      before: expect.objectContaining({ config: { digestDay: 'monday' }, secrets: { personalToken: ISO_TIME } }),
      after: expect.objectContaining({
        config: { digestDay: 'friday' },
        secrets: { personalToken: ISO_TIME, calendarKey: ISO_TIME },
      }),
    });

    // The settings write leaves a lifecycle row at the user's own scope, with no act.
    const [lifecycleRow] = await pollUntil(
      async () => {
        const rows = await db.client.pluginLifecycleEvent.findMany({
          where: { pluginId: arranged.plugin.id, event: PluginLifecycleEventType.ConfigUpdated },
        });

        return rows.length > 0 ? rows : undefined;
      },
      { description: "the user settings write's lifecycle row", timeoutMs: ROW_LANDS_MS },
    );
    expect(lifecycleRow).toEqual(
      expect.objectContaining({
        scopeType: PluginGrantScope.User,
        scopeId: arranged.user.user.id,
        payload: { actId: null },
      }),
    );

    // Nor does any other row of the audit or lifecycle logs hold a value.
    const logs = JSON.stringify([
      await db.client.auditLog.findMany(),
      await db.client.pluginLifecycleEvent.findMany({ where: { pluginId: arranged.plugin.id } }),
    ]);
    for (const value of [token, rotated, calendarKey]) {
      expect(logs).not.toContain(value);
    }
  });

  it('a first switch-on to a required user part is refused without a document, and secrets do not stand in (#228)', async () => {
    const arranged = await arrange({
      ...SETTINGS,
      user: { ...SETTINGS.user, required: true },
    } as PluginManifest['config']);

    const refused = await switchOn(arranged, 409, { secrets: { personalToken: secretValue() } });

    expect(refused.body).toEqual(
      expect.objectContaining({ code: 'PLUGIN_UNIT_CONFIG_REQUIRED', issues: [], documentRequired: true }),
    );
    expect(await db.client.userPlugin.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);

    await switchOn(arranged, 200, { config: { digestDay: 'monday' }, secrets: { personalToken: secretValue() } });
  });

  // Every reader of "served" judges the user's own settings by the user
  // part: the user's plugin list and the ability alike (#228).
  it('a user whose document the user part rejects reads needs_configuration and is not served, until their settings write fixes it (#228)', async () => {
    const arranged = await arrange();
    await switchOn(arranged, 200, { config: { digestDay: 'monday' }, secrets: { personalToken: secretValue() } });
    expect(await userUnit(arranged)).toMatchObject({ enabled: true, state: 'on', dormancy: null });
    expect(await pluginAbilitySlugsForUser(db.client, arranged.plugin.id, arranged.user.user.id)).toEqual([
      USER_CHECK.slug,
    ]);

    // What a version tightening the schema leaves behind: a stored document the part rejects.
    await db.client.userPlugin.updateMany({
      where: { pluginId: arranged.plugin.id, userId: arranged.user.user.id },
      data: { config: { digestDay: 42 } },
    });

    expect(await userUnit(arranged)).toMatchObject({
      enabled: true,
      state: 'needs_configuration',
      dormancy: 'needs_configuration',
    });
    expect(await pluginAbilitySlugsForUser(db.client, arranged.plugin.id, arranged.user.user.id)).toEqual([]);

    await patchSettings(arranged, { config: { digestDay: 'tuesday' } }).expect(200);

    expect(await userUnit(arranged)).toMatchObject({ enabled: true, state: 'on', dormancy: null });
    expect(await pluginAbilitySlugsForUser(db.client, arranged.plugin.id, arranged.user.user.id)).toEqual([
      USER_CHECK.slug,
    ]);
  });

  it('the settings PATCH 404s before a switch-on, the read answers an empty document, and a plugin with no user part has no settings (#228)', async () => {
    const arranged = await arrange();

    const notEnrolled = await patchSettings(arranged, { secrets: { personalToken: secretValue() } }).expect(404);
    expect(notEnrolled.body.code).toBe('PLUGIN_UNIT_NOT_ENROLLED');
    expect(await db.client.pluginSecret.count({ where: { pluginId: arranged.plugin.id } })).toBe(0);

    const read = await readSettings(arranged).expect(200);
    expect(read.body).toEqual(
      expect.objectContaining({
        config: {},
        secrets: [
          expect.objectContaining({ name: 'personalToken', set: false, updatedAt: null }),
          expect.objectContaining({ name: 'calendarKey', set: false, updatedAt: null }),
        ],
      }),
    );

    const noUserPart = await arrange({ server: SETTINGS.server } as PluginManifest['config']);
    const undeclaredWrite = await patchSettings(noUserPart, { config: { digestDay: 'monday' } }).expect(422);
    const undeclaredRead = await readSettings(noUserPart).expect(422);
    expect(undeclaredWrite.body).toEqual(expect.objectContaining({ code: 'PLUGIN_SETTINGS_UNDECLARED', part: 'user' }));
    expect(undeclaredRead.body).toEqual(expect.objectContaining({ code: 'PLUGIN_SETTINGS_UNDECLARED', part: 'user' }));
  });

  // An API key acts for its owner but is not the owner, whatever its scope,
  // and a user's settings are read and written by that user alone (#228).
  // The owner's session is the control.
  it("refuses an API key on its owner's settings, read or write (#228)", async () => {
    const arranged = await arrange();
    await switchOn(arranged, 200, { config: { digestDay: 'monday' }, secrets: { personalToken: secretValue() } });
    const key = await mintApiKey(baseUrl, db.client, arranged.user, {
      slugs: ['read:plugin:installed'],
      resourceType: ResourceType.Plugin,
    });
    const before = await readSettings(arranged).expect(200);

    await readSettings(arranged, key).expect(403);
    await patchSettings(
      arranged,
      { config: { digestDay: 'friday' }, secrets: { calendarKey: secretValue() } },
      key,
    ).expect(403);

    expect((await readSettings(arranged).expect(200)).body).toEqual(before.body);
  });

  // `/users/me` addresses the caller's own unit and no other: a second
  // user's write lands on their own unit, never on the first user's (#228).
  it("a second user's settings write never touches the first user's settings or secret status (#228)", async () => {
    const first = await arrange();
    await switchOn(first, 200, { config: { digestDay: 'monday' }, secrets: { personalToken: secretValue() } });
    const firstBefore = await readSettings(first).expect(200);
    const second: Arranged = { plugin: first.plugin, user: await actors.user() };

    await switchOn(second, 200, { config: { digestDay: 'sunday' }, secrets: { personalToken: secretValue() } });
    await patchSettings(second, {
      config: { digestDay: 'saturday' },
      secrets: { personalToken: secretValue(), calendarKey: secretValue() },
    }).expect(200);

    // The second user reads their own write, and the first user still reads theirs untouched.
    expect((await readSettings(second).expect(200)).body).toEqual(
      expect.objectContaining({ config: { digestDay: 'saturday' } }),
    );
    expect((await readSettings(first).expect(200)).body).toEqual(firstBefore.body);
    expect(firstBefore.body).toEqual(
      expect.objectContaining({
        config: { digestDay: 'monday' },
        secrets: [
          expect.objectContaining({ name: 'personalToken', set: true }),
          expect.objectContaining({ name: 'calendarKey', set: false, updatedAt: null }),
        ],
      }),
    );
  });
});
