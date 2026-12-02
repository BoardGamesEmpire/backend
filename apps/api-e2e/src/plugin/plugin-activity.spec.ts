import type { Plugin } from '@bge/database';
import {
  PluginActivityCounter,
  PluginActivityResolution,
  PluginGrantScope,
  PluginGrantStatus,
  RiskLevel,
} from '@bge/database';
import { bucketStart } from '@bge/plugin';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import { FIXTURE_ACT_ID } from './plugin-row-fixtures';

/** The keys that would name a household or a user. None may appear anywhere in a server read (#67). */
const UNIT_ID_KEYS = new Set(['scopeId', 'householdId', 'userId']);

/** Every key anywhere in a JSON value, however deeply nested. */
function keysIn(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysIn);
  }

  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, nested]) => [key, ...keysIn(nested)]);
  }

  return [];
}

/**
 * Optional at server scope and bound to the fixture's `weekly-digest`
 * feature, so refusing it on the Server unit disables the feature and marks
 * the plugin degraded.
 */
const POLICY_FOR_DIGEST: Check = {
  slug: 'read:safe_http_policy',
  required: false,
  reason: { en: 'Inspects the outbound HTTP policy before scheduling digest delivery.' },
  consentScope: 'server',
  feature: 'weekly-digest',
};

/**
 * The server admin's plugin activity reads over HTTP (#67): one plugin's
 * activity at `GET /plugins/:slug/activity` and the fleet snapshot at
 * `GET /plugin-activity`. Pinned here: the server-plugin read gate, the
 * totals per kind of consent unit that never name a household or user, the
 * range refusal's stable code, the unknown slug's 404, and that
 * `GET /plugins/activity` still reads the plugin slugged `activity`.
 *
 * Buckets are written directly: the recorder and its flush are PR A's, with
 * their own specs.
 */
describe("a plugin's activity, read by the server admin (#67)", () => {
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

  const readActivity = (actor: Caller, slug: string, query = '') =>
    request(baseUrl).get(`/api/plugins/${slug}/activity${query}`).set(actor.headers);
  const readSnapshot = (actor: Caller) => request(baseUrl).get('/api/plugin-activity').set(actor.headers);

  /**
   * A plugin with an outbound call counted for the Server unit, two
   * households and a user, five minutes ago, in both a Minute and an Hour
   * bucket, so the activity read and the snapshot each find it.
   */
  const arrangeActivity = async (options: { readonly checks?: readonly Check[] } = {}): Promise<Plugin> => {
    const owner = await actors.user();
    const [{ household: h1 }, { household: h2 }] = await Promise.all([
      actors.householdWithMembers({ owner, name: 'Plugin activity route h1' }),
      actors.householdWithMembers({ owner, name: 'Plugin activity route h2' }),
    ]);
    const plugin = await arrangeInventoryPlugin(db.client, { checks: options.checks });
    const at = new Date(Date.now() - 5 * 60_000);
    const units = [
      { scopeType: PluginGrantScope.Server, scopeId: '', householdId: null, userId: null, count: 2n },
      { scopeType: PluginGrantScope.Household, scopeId: h1.id, householdId: h1.id, userId: null, count: 3n },
      { scopeType: PluginGrantScope.Household, scopeId: h2.id, householdId: h2.id, userId: null, count: 4n },
      { scopeType: PluginGrantScope.User, scopeId: owner.user.id, householdId: null, userId: owner.user.id, count: 1n },
    ];

    await db.client.pluginActivityBucket.createMany({
      data: [PluginActivityResolution.Minute, PluginActivityResolution.Hour].flatMap((resolution) =>
        units.map((unit) => ({
          pluginId: plugin.id,
          ...unit,
          counter: PluginActivityCounter.OutboundCall,
          label: 'api.example.com',
          resolution,
          bucketStart: bucketStart(at, resolution),
          errors: 1n,
          durationMsSum: 250n,
        })),
      ),
    });

    return plugin;
  };

  describe('GET /plugins/:slug/activity', () => {
    it('answers the server admin with totals per kind of consent unit, naming no household or user', async () => {
      const admin = await actors.admin();
      const plugin = await arrangeActivity();

      const response = await readActivity(admin, plugin.slug).expect(200);
      const { activity } = response.body;

      expect(activity).toMatchObject({
        plugin: { id: plugin.id, slug: plugin.slug },
        resolution: PluginActivityResolution.Minute,
        from: expect.any(String),
        to: expect.any(String),
      });
      expect(activity.series.map((series: { scopeType: string }) => series.scopeType)).toEqual([
        PluginGrantScope.Server,
        PluginGrantScope.Household,
        PluginGrantScope.User,
      ]);
      // Households h1 and h2 are summed into one series.
      expect(activity.series[1].points).toEqual([{ at: expect.any(String), count: 7, errors: 2, durationMsSum: 500 }]);
      expect(keysIn(response.body).filter((key) => UNIT_ID_KEYS.has(key))).toEqual([]);

      for (const series of activity.series) {
        for (const point of series.points) {
          expect(typeof point.count).toBe('number');
          expect(typeof point.errors).toBe('number');
          expect(typeof point.durationMsSum).toBe('number');
        }
      }
    });

    it('refuses a range whose start is after its end, with the stable code', async () => {
      const admin = await actors.admin();
      const plugin = await arrangeActivity();
      const to = new Date(Date.now() - 60 * 60_000).toISOString();
      const from = new Date().toISOString();

      const response = await readActivity(admin, plugin.slug, `?from=${from}&to=${to}`).expect(400);

      expect(response.body).toMatchObject({ code: 'PLUGIN_ACTIVITY_RANGE', reason: 'from_after_to' });
    });

    it('answers an unknown slug as 404, with the stable code', async () => {
      const admin = await actors.admin();

      const response = await readActivity(admin, 'no-such-plugin').expect(404);

      expect(response.body).toMatchObject({ code: 'PLUGIN_ACTIVITY_NOT_FOUND', slug: 'no-such-plugin' });
    });
  });

  describe('GET /plugin-activity', () => {
    it('lists the plugin with its last day of activity and whether it is degraded', async () => {
      const admin = await actors.admin();
      const plugin = await arrangeActivity({ checks: [POLICY_FOR_DIGEST] });
      // Refused on the Server unit, so the feature it is bound to is off.
      await db.client.pluginGrant.create({
        data: {
          pluginId: plugin.id,
          scopeType: PluginGrantScope.Server,
          scopeId: '',
          permissionSlug: POLICY_FOR_DIGEST.slug,
          status: PluginGrantStatus.Denied,
          actId: FIXTURE_ACT_ID,
          decidedAt: new Date(),
          decidedRiskLevel: RiskLevel.Medium,
        },
      });

      const response = await readSnapshot(admin).expect(200);
      const entry = response.body.plugins.find(
        (candidate: { plugin: { slug: string } }) => candidate.plugin.slug === plugin.slug,
      );

      expect(entry).toMatchObject({
        plugin: { id: plugin.id, slug: plugin.slug },
        degraded: true,
        disabledFeatureCount: 1,
      });
      expect(entry.last24h).toContainEqual({ counter: PluginActivityCounter.OutboundCall, count: 10, errors: 4 });
      expect(keysIn(response.body).filter((key) => UNIT_ID_KEYS.has(key))).toEqual([]);
    });
  });

  it('refuses a plain user on both server reads', async () => {
    const user = await actors.user();
    const plugin = await arrangeActivity();

    await readActivity(user, plugin.slug).expect(403);
    await readSnapshot(user).expect(403);
  });

  // `activity` is a valid plugin slug and not reserved, so `/plugins/activity`
  // belongs to the plugin slugged `activity`. The fleet snapshot lives at
  // `/plugin-activity` for that reason. A one-segment literal route such as
  // `@Get('activity')` on PluginsController would capture this path; the body
  // here is the single-plugin read's, which no such route would answer.
  it('leaves GET /plugins/activity to the plugin slugged activity', async () => {
    const admin = await actors.admin();
    const plugin = await arrangeInventoryPlugin(db.client, { slug: 'activity' });

    const response = await request(baseUrl).get('/api/plugins/activity').set(admin.headers).expect(200);

    expect(response.body).toEqual({
      plugin: expect.objectContaining({
        id: plugin.id,
        slug: 'activity',
        displayName: 'Inventory Fixture',
        executionMode: expect.any(String),
        features: expect.any(Array),
      }),
    });
  });
});
