import type { Plugin, Prisma } from '@bge/database';
import {
  PluginExecutionMode,
  PluginGrantScope,
  PluginGrantStatus,
  PluginLifecycleEventType,
  PluginScope,
  RiskLevel,
} from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { FIXTURE_ACT_ID, pluginRowData, stagedUpdateColumns } from './plugin-row-fixtures';

/**
 * The wire half of #320: enable/disable, server settings PATCH, and uninstall
 * asserted as PERSISTED STATE and as what a subsequent request can see —
 * the tombstone answering 410, the purge being real rows gone, the
 * lifecycle table carrying the affected units — none of which a mocked
 * `DatabaseService` can observe.
 */
describe('plugin lifecycle (server-level)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PLUGINS_PATH = '/api/plugins';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /**
   * Arranged directly rather than through an install endpoint — none exists
   * (ingress is #84); the row IS the installed state. The slug stays the
   * fixture's own `acme.demo-sink`: the manifest's namespace rules (event, queue,
   * and own-table prefixes) are pinned to it, so an overridden slug fails
   * stored-manifest re-validation — correctly — as corrupted state. The
   * between-test truncate keeps the unique slug collision-free per test.
   */
  const arrangePlugin = async (overrides: Partial<Prisma.PluginUncheckedCreateInput> = {}): Promise<Plugin> => {
    // A server settings part that types webhookUrl as a string, so a write can fail it (#581).
    const manifest = buildPluginManifest({
      config: { server: { schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } } } },
    });
    const slug = manifest.slug;

    return db.client.plugin.create({
      data: pluginRowData({
        slug,
        version: manifest.version,
        scope: PluginScope.Server,
        manifestJson: manifest as never,
        enabled: false,
        ...overrides,
      }),
    });
  };

  const post = (actor: SessionActor, path: string, body: Record<string, unknown> = {}) =>
    request(baseUrl).post(`${PLUGINS_PATH}${path}`).set(actor.headers).send(body);

  const patchConfig = (actor: SessionActor, slug: string, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${PLUGINS_PATH}/${slug}/settings`).set(actor.headers).send(body);

  describe('authorization', () => {
    it('refuses a non-admin at the policy gate', async () => {
      const user = await actors.user();
      const plugin = await arrangePlugin();

      await post(user, `/${plugin.slug}/enable`).expect(403);
    });

    it('refuses an unauthenticated caller', async () => {
      const plugin = await arrangePlugin();

      await request(baseUrl).post(`${PLUGINS_PATH}/${plugin.slug}/enable`).send({}).expect(401);
    });
  });

  describe('enable / disable', () => {
    it('enable persists the flag and returns the row with a success message', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      const response = await post(admin, `/${plugin.slug}/enable`).expect(200);

      expect(response.body.plugin.enabled).toBe(true);
      expect(response.body.message).toContain(plugin.slug);

      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row.enabled).toBe(true);
    });

    it('enable writes a UnitSwitchedOn lifecycle row for the server, no consent act behind it (#1153)', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      await post(admin, `/${plugin.slug}/enable`).expect(200);

      const rows = await pollUntil(
        async () => {
          const found = await db.client.pluginLifecycleEvent.findMany({
            where: { pluginId: plugin.id, event: PluginLifecycleEventType.UnitSwitchedOn },
          });

          return found.length > 0 ? found : undefined;
        },
        { description: `the server switch-on lifecycle row for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ scopeType: PluginGrantScope.Server, scopeId: null, payload: { actId: null } });
    });

    it('enable is idempotent over the wire', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      const response = await post(admin, `/${plugin.slug}/enable`).expect(200);
      expect(response.body.plugin.enabled).toBe(true);
    });

    it('disable persists the flag', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      await post(admin, `/${plugin.slug}/disable`).expect(200);

      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row.enabled).toBe(false);
    });

    it('disable writes a UnitSwitchedOff lifecycle row for the server (#1153)', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      await post(admin, `/${plugin.slug}/disable`).expect(200);

      const rows = await pollUntil(
        async () => {
          const found = await db.client.pluginLifecycleEvent.findMany({
            where: { pluginId: plugin.id, event: PluginLifecycleEventType.UnitSwitchedOff },
          });

          return found.length > 0 ? found : undefined;
        },
        { description: `the server switch-off lifecycle row for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ scopeType: PluginGrantScope.Server, scopeId: null, payload: { actId: null } });
    });

    it('an unknown slug is 404 with the domain code', async () => {
      const admin = await actors.admin();

      const response = await post(admin, `/absent-${randomUUID().slice(0, 8)}/enable`).expect(404);
      expect(response.body.code).toBe('PLUGIN_LIFECYCLE_NOT_FOUND');
    });
  });

  describe('server settings PATCH', () => {
    it('persists a schema-valid payload', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      const response = await patchConfig(admin, plugin.slug, {
        config: { webhookUrl: 'https://e2e.example.test/hook' },
      }).expect(200);

      expect(response.body.plugin.config).toEqual({ webhookUrl: 'https://e2e.example.test/hook' });

      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row.config).toEqual({ webhookUrl: 'https://e2e.example.test/hook' });
    });

    it('rejects a schema-violating payload as 422 carrying the issues, each in plain language (#1173)', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ config: { webhookUrl: 'https://before.example.test' } });

      const response = await patchConfig(admin, plugin.slug, { config: { webhookUrl: 42 } }).expect(422);

      expect(response.body.code).toBe('PLUGIN_CONFIG_VALIDATION');
      expect(response.body.slug).toBe(plugin.slug);
      expect(response.body.issues).toEqual([
        { path: '/webhookUrl', keyword: 'type', message: 'This must be text.', params: { types: ['string'] } },
      ]);
      // A marker the edge left unrendered would reach the client as an object.
      expect(response.text).not.toContain('__i18nMessage');

      // The write never happened — LWW does not mean write-then-check.
      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row.config).toEqual({ webhookUrl: 'https://before.example.test' });
    });

    it('rejects a body without the config wrapper at the validation pipe', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      await patchConfig(admin, plugin.slug, { webhookUrl: 'https://naked.example.test' }).expect(400);
    });
  });

  describe('execution mode override (#197, #579)', () => {
    const patchExecutionMode = (actor: SessionActor, slug: string, body: Record<string, unknown>) =>
      request(baseUrl).patch(`${PLUGINS_PATH}/${slug}/execution-mode`).set(actor.headers).send(body);

    // A feedback-sink plugin's category can't run apart, so over the wire
    // this proves the refusal and an in-process override; the unit specs
    // cover a data-gateway plugin, whose category can.
    it("a server admin's override is audited and refused for a category that can't run apart (#197)", async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      const refused = await patchExecutionMode(admin, plugin.slug, {
        mode: PluginExecutionMode.SeparateProcess,
      }).expect(409);

      expect(refused.body).toMatchObject({
        code: 'PLUGIN_EXECUTION_MODE_UNSUPPORTED',
        slug: plugin.slug,
        category: 'feedback-sink',
      });
      expect((await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } })).executionModeOverride).toBeNull();

      const response = await patchExecutionMode(admin, plugin.slug, { mode: PluginExecutionMode.InProcess }).expect(
        200,
      );

      expect(response.body.plugin.executionModeOverride).toBe(PluginExecutionMode.InProcess);
      expect(response.body.message).toContain(plugin.slug);

      // The plugin already ran in-process, so nothing waits on a restart.
      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row).toMatchObject({ executionModeOverride: PluginExecutionMode.InProcess, restartRequired: false });

      const lifecycleRows = await pollUntil(
        async () => {
          const found = await db.client.pluginLifecycleEvent.findMany({
            where: { pluginId: plugin.id, event: PluginLifecycleEventType.ExecutionModeChanged },
          });

          return found.length > 0 ? found : undefined;
        },
        { description: `the execution mode lifecycle row for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      expect(lifecycleRows).toHaveLength(1);
      expect(lifecycleRows[0]).toMatchObject({
        pluginSlug: plugin.slug,
        scopeType: null,
        payload: { executionModeOverride: { before: null, after: PluginExecutionMode.InProcess } },
      });

      const auditRows = await pollUntil(
        async () => {
          const found = await db.client.auditLog.findMany({
            where: { event: PluginEvent.ExecutionModeChanged, subjectId: plugin.id },
          });

          return found.length > 0 ? found : undefined;
        },
        { description: `the execution mode audit row for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].payload).toEqual({
        before: { id: plugin.id, slug: plugin.slug, executionModeOverride: null },
        after: { id: plugin.id, slug: plugin.slug, executionModeOverride: PluginExecutionMode.InProcess },
      });

      // The same choice again writes nothing: the row is untouched.
      await patchExecutionMode(admin, plugin.slug, { mode: PluginExecutionMode.InProcess }).expect(200);
      expect((await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } })).updatedAt).toEqual(row.updatedAt);

      // A server admin clears the choice over the wire (#579). Its event is
      // emitted after the repeat's would have been, so once its rows land,
      // any rows the repeat recorded have landed too.
      const cleared = await patchExecutionMode(admin, plugin.slug, { mode: null }).expect(200);

      expect(cleared.body.plugin.executionModeOverride).toBeNull();
      expect((await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } })).executionModeOverride).toBeNull();

      const changeRows = () =>
        db.client.pluginLifecycleEvent.findMany({
          where: { pluginId: plugin.id, event: PluginLifecycleEventType.ExecutionModeChanged },
          orderBy: { occurredAt: 'asc' },
        });
      const auditRowsOf = () =>
        db.client.auditLog.findMany({
          where: { event: PluginEvent.ExecutionModeChanged, subjectId: plugin.id },
          orderBy: { occurredAt: 'asc' },
        });
      await pollUntil(
        async () => {
          const [lifecycle, audit] = await Promise.all([changeRows(), auditRowsOf()]);

          return lifecycle.length >= 2 && audit.length >= 2 ? true : undefined;
        },
        { description: `the clear's lifecycle and audit rows for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      // One row each for the set and the clear, none for the repeat.
      const lifecycleAfter = await changeRows();
      expect(lifecycleAfter.map((each) => each.payload)).toEqual([
        { executionModeOverride: { before: null, after: PluginExecutionMode.InProcess } },
        { executionModeOverride: { before: PluginExecutionMode.InProcess, after: null } },
      ]);
      expect(await auditRowsOf()).toHaveLength(2);
    });

    it('refuses a body without a mode, or with one outside the enum, at the validation pipe (#197)', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      await patchExecutionMode(admin, plugin.slug, {}).expect(400);
      // The mode's retired name (#197).
      await patchExecutionMode(admin, plugin.slug, { mode: 'Worker' }).expect(400);
    });

    it('refuses a caller who is not a server admin at the policy gate (#197)', async () => {
      const user = await actors.user();
      const plugin = await arrangePlugin();

      await patchExecutionMode(user, plugin.slug, { mode: null }).expect(403);
    });
  });

  describe('uninstall', () => {
    const arrangeConsentSurface = async (plugin: Plugin) => {
      await db.client.pluginPermission.create({
        data: { pluginId: plugin.id, slug: `plugin|${plugin.slug}|manage:digest`, riskLevel: RiskLevel.Low },
      });
      // A durable DENIAL — the purge must not preserve it (reinstall is fresh consent).
      await db.client.pluginGrant.create({
        data: {
          pluginId: plugin.id,
          scopeType: PluginGrantScope.Server,
          scopeId: '',
          permissionSlug: 'feedback:read',
          status: PluginGrantStatus.Denied,
          actId: FIXTURE_ACT_ID,
          decidedAt: new Date(),
          decidedRiskLevel: RiskLevel.Medium,
        },
      });
    };

    it('marks the plugin uninstalled, purges consent, clears the staged update, switches every unit enablement off keeping its configuration, and reports the affected units (#1328)', async () => {
      const admin = await actors.admin();
      const owner = await actors.user();
      const { household } = await actors.householdWithMembers({ owner });
      const plugin = await arrangePlugin({
        scope: PluginScope.Household,
        manifestJson: buildPluginManifest({ scope: 'household' }) as never,
        enabled: true,
        ...stagedUpdateColumns({ version: '1.3.0' }),
      });
      await arrangeConsentSurface(plugin);
      const householdConfig = { webhookUrl: 'https://household.example.test/hook' };
      const userConfig = { webhookUrl: 'https://user.example.test/hook' };
      await db.client.householdPlugin.create({
        data: { householdId: household.id, pluginId: plugin.id, enabled: true, config: householdConfig },
      });
      await db.client.userPlugin.create({
        data: { userId: admin.user.id, pluginId: plugin.id, enabled: true, config: userConfig },
      });

      const response = await post(admin, `/${plugin.slug}/uninstall`).expect(200);

      expect(response.body.affectedUnits).toEqual([
        { scopeType: 'Household', householdId: household.id },
        { scopeType: 'User', userId: admin.user.id },
      ]);

      const row = await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } });
      expect(row.uninstalledAt).not.toBeNull();
      expect(row.enabled).toBe(false);
      expect(row.restartRequired).toBe(true);
      expect(row.pendingVersion).toBeNull();
      expect(row.pendingSha256).toBeNull();
      expect(row.pendingSince).toBeNull();
      expect(row.pendingStagingId).toBeNull();

      await expect(db.client.pluginGrant.count({ where: { pluginId: plugin.id } })).resolves.toBe(0);
      await expect(db.client.pluginPermission.count({ where: { pluginId: plugin.id } })).resolves.toBe(0);
      // Retained by default, each switched off with its configuration kept:
      // nothing reads as on for a plugin that is not installed, and a
      // reinstall finds every unit off (#1328).
      await expect(db.client.householdPlugin.findMany({ where: { pluginId: plugin.id } })).resolves.toEqual([
        expect.objectContaining({ householdId: household.id, enabled: false, config: householdConfig }),
      ]);
      await expect(db.client.userPlugin.findMany({ where: { pluginId: plugin.id } })).resolves.toEqual([
        expect.objectContaining({ userId: admin.user.id, enabled: false, config: userConfig }),
      ]);
    });

    it('purgeData: true deletes the retained unit settings rows', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();
      await db.client.userPlugin.create({ data: { userId: admin.user.id, pluginId: plugin.id, enabled: true } });

      await post(admin, `/${plugin.slug}/uninstall`, { purgeData: true }).expect(200);

      await expect(db.client.userPlugin.count({ where: { pluginId: plugin.id } })).resolves.toBe(0);
    });

    it('a form-encoded purgeData=false stays an opt-OUT — the retained rows survive', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();
      await db.client.userPlugin.create({ data: { userId: admin.user.id, pluginId: plugin.id, enabled: true } });

      await request(baseUrl)
        .post(`${PLUGINS_PATH}/${plugin.slug}/uninstall`)
        .set(admin.headers)
        .type('form')
        .send('purgeData=false')
        .expect(200);

      await expect(db.client.userPlugin.count({ where: { pluginId: plugin.id } })).resolves.toBe(1);
    });

    it('writes the lifecycle provenance row carrying the affected units', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();
      await db.client.userPlugin.create({ data: { userId: admin.user.id, pluginId: plugin.id, enabled: true } });

      await post(admin, `/${plugin.slug}/uninstall`).expect(200);

      // The listener persists post-commit and out-of-band, so the row lands
      // after the response.
      const rows = await pollUntil(
        async () => {
          const found = await db.client.pluginLifecycleEvent.findMany({
            where: { pluginId: plugin.id, event: PluginLifecycleEventType.Uninstalled },
            select: { payload: true, manifestVersion: true },
          });

          return found.length > 0 ? found : undefined;
        },
        { description: `the uninstall lifecycle row for '${plugin.slug}'`, timeoutMs: 5_000 },
      );

      expect(rows).toHaveLength(1);
      expect(rows[0].manifestVersion).toBe(plugin.version);
      expect(rows[0].payload).toEqual({
        affectedUnits: [{ scopeType: 'User', userId: admin.user.id }],
      });
    });

    it('a second uninstall is 410 — the tombstone answers, not a 404', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin();

      await post(admin, `/${plugin.slug}/uninstall`).expect(200);
      const response = await post(admin, `/${plugin.slug}/uninstall`).expect(410);

      expect(response.body.code).toBe('PLUGIN_LIFECYCLE_TOMBSTONED');
      expect(response.body.slug).toBe(plugin.slug);
    });

    it('enable answers 410 once the row is tombstoned', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      await post(admin, `/${plugin.slug}/uninstall`).expect(200);

      await post(admin, `/${plugin.slug}/enable`).expect(410);
    });

    it('the config write answers 410 once the row is tombstoned', async () => {
      const admin = await actors.admin();
      const plugin = await arrangePlugin({ enabled: true });

      await post(admin, `/${plugin.slug}/uninstall`).expect(200);

      await patchConfig(admin, plugin.slug, { config: {} }).expect(410);
    });
  });
});
