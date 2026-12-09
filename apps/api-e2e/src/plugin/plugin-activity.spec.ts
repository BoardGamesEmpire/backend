import type { Plugin } from '@bge/database';
import {
  PluginActivityCounter,
  PluginActivityResolution,
  PluginGrantScope,
  PluginGrantStatus,
  ResourceType,
  RiskLevel,
  SERVER_SCOPE_SENTINEL,
} from '@bge/database';
import { bucketStart } from '@bge/plugin';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { Check } from './manifest-checks';
import type { ActivityUnitColumns } from './plugin-activity-fixtures';
import {
  expectNamesNoUnit,
  householdUnitColumns,
  SERVER_UNIT_COLUMNS,
  userUnitColumns,
} from './plugin-activity-fixtures';
import { FIXTURE_ACT_ID } from './plugin-row-fixtures';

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
 * Optional at server scope and bound to a second feature, `monthly-report`.
 * Nobody decides on it, so that feature is off while it waits.
 */
const SETTINGS_FOR_REPORT: Check = {
  slug: 'manage:safe_http_policy',
  required: false,
  reason: { en: 'Adjusts the outbound HTTP policy for the monthly report it sends.' },
  consentScope: 'server',
  feature: 'monthly-report',
};

/** The fixture's `weekly-digest`, and a `monthly-report` for {@link SETTINGS_FOR_REPORT} to gate. */
const TWO_FEATURES: PluginManifest['features'] = [
  {
    name: 'weekly-digest',
    displayName: { en: 'Weekly digest' },
    description: { en: 'Sends a weekly summary of collected feedback.' },
  },
  {
    name: 'monthly-report',
    displayName: { en: 'Monthly report' },
    description: { en: 'Sends a monthly report of collected feedback.' },
  },
];

/** One consent unit's bucket columns, and how many outbound calls it counted. */
interface CountedUnit extends ActivityUnitColumns {
  readonly count: bigint;
}

/**
 * Plugin activity reads over HTTP (#67): the server admin's, at
 * `GET /plugins/:slug/activity` and the plugin activity snapshot at
 * `GET /plugin-activity`, and each consent unit's own, at
 * `GET /households/:householdId/plugins/:slug/activity` and
 * `GET /users/me/plugins/:slug/activity`. Pinned here: the server-plugin read
 * gate, the totals per kind of consent unit that never name a household or
 * user, the range refusal's stable code, the unknown slug's 404, that
 * `GET /plugins/activity` still reads the plugin slugged `activity`, and that
 * a household admin or a user reads their own unit's counts and no one
 * else's.
 *
 * Buckets are written directly: the recorder and its flush have specs of
 * their own.
 */
describe("a plugin's activity, read over HTTP (#67)", () => {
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
   * Counts an outbound call for each unit five minutes ago, in both a Minute
   * and an Hour bucket, so the activity read and the snapshot each find it.
   * Each unit's bucket has one error and 250 ms of calls.
   */
  const countOutboundCalls = async (plugin: Plugin, units: readonly CountedUnit[]): Promise<void> => {
    const at = new Date(Date.now() - 5 * 60_000);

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
  };

  /**
   * A plugin with an outbound call counted for the Server unit, two
   * households and a user, and the ids of those households and that user.
   */
  const arrangeActivity = async (
    options: { readonly checks?: readonly Check[]; readonly features?: PluginManifest['features'] } = {},
  ): Promise<{ readonly plugin: Plugin; readonly unitIds: readonly string[] }> => {
    const owner = await actors.user();
    const [{ household: h1 }, { household: h2 }] = await Promise.all([
      actors.householdWithMembers({ owner, name: 'Plugin activity route h1' }),
      actors.householdWithMembers({ owner, name: 'Plugin activity route h2' }),
    ]);
    const plugin = await arrangeInventoryPlugin(db.client, {
      checks: options.checks,
      manifest: options.features === undefined ? undefined : { features: options.features },
    });

    await countOutboundCalls(plugin, [
      { ...SERVER_UNIT_COLUMNS, count: 2n },
      { ...householdUnitColumns(h1.id), count: 3n },
      { ...householdUnitColumns(h2.id), count: 4n },
      { ...userUnitColumns(owner.user.id), count: 1n },
    ]);

    return { plugin, unitIds: [h1.id, h2.id, owner.user.id] };
  };

  describe('GET /plugins/:slug/activity', () => {
    it('answers the server admin with totals per kind of consent unit, naming no household or user', async () => {
      const admin = await actors.admin();
      const { plugin, unitIds } = await arrangeActivity();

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
      expectNamesNoUnit(response.body, unitIds);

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
      const { plugin } = await arrangeActivity();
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
    // Two features off, one refused and one waiting on a decision, so a count
    // that stopped at the first would show (#67).
    it('lists the plugin with its last day of activity, its features off, and whether it is degraded', async () => {
      const admin = await actors.admin();
      const { plugin, unitIds } = await arrangeActivity({
        checks: [POLICY_FOR_DIGEST, SETTINGS_FOR_REPORT],
        features: TWO_FEATURES,
      });
      // `weekly-digest` also needs the fixture's `manage:digest`, granted
      // here so the refusal of POLICY_FOR_DIGEST is the only thing that turns
      // it off, as `denied`. Nobody decides on SETTINGS_FOR_REPORT, so
      // `monthly-report` is off too, as `pending` (#67).
      const serverDecision = (permissionSlug: string, status: PluginGrantStatus, decidedRiskLevel: RiskLevel) => ({
        pluginId: plugin.id,
        scopeType: PluginGrantScope.Server,
        scopeId: SERVER_SCOPE_SENTINEL,
        permissionSlug,
        status,
        actId: FIXTURE_ACT_ID,
        decidedAt: new Date(),
        decidedRiskLevel,
      });
      await db.client.pluginGrant.createMany({
        data: [
          serverDecision(`plugin|${plugin.slug}|manage:digest`, PluginGrantStatus.Granted, RiskLevel.Low),
          serverDecision(POLICY_FOR_DIGEST.slug, PluginGrantStatus.Denied, RiskLevel.Medium),
        ],
      });

      // The control: the Server unit's feature state gives each feature the
      // reason the count rests on.
      const features = await request(baseUrl)
        .get(`/api/plugins/${plugin.slug}/features`)
        .set(admin.headers)
        .expect(200);
      expect(
        features.body.featureState.features.map((feature: { name: string; reason: string | null }) => [
          feature.name,
          feature.reason,
        ]),
      ).toEqual([
        ['weekly-digest', 'denied'],
        ['monthly-report', 'pending'],
      ]);

      const response = await readSnapshot(admin).expect(200);
      const entry = response.body.plugins.find(
        (candidate: { plugin: { slug: string } }) => candidate.plugin.slug === plugin.slug,
      );

      expect(entry).toMatchObject({
        plugin: { id: plugin.id, slug: plugin.slug },
        degraded: true,
        disabledFeatureCount: 2,
        manifestUnreadable: false,
      });
      expect(entry.last24h).toContainEqual({ counter: PluginActivityCounter.OutboundCall, count: 10, errors: 4 });
      expectNamesNoUnit(response.body, unitIds);
    });

    // Nothing says which of its features run, so it must not look healthy
    // (#67).
    it("marks a plugin whose stored plugin manifest can't be read, and degraded", async () => {
      const admin = await actors.admin();
      const { plugin } = await arrangeActivity();
      await db.client.plugin.update({ where: { id: plugin.id }, data: { manifestJson: { nonsense: true } } });

      const response = await readSnapshot(admin).expect(200);
      const entry = response.body.plugins.find(
        (candidate: { plugin: { slug: string } }) => candidate.plugin.slug === plugin.slug,
      );

      expect(entry).toMatchObject({
        plugin: { id: plugin.id, slug: plugin.slug },
        degraded: true,
        disabledFeatureCount: 0,
        manifestUnreadable: true,
      });
      expect(entry.last24h).toContainEqual({ counter: PluginActivityCounter.OutboundCall, count: 10, errors: 4 });
    });
  });

  /**
   * Each consent unit reads its own counts only (#67). Every unit around the
   * reader has counts of its own, each a different number, so a count that
   * leaked from another unit would change the answer, and the ids of the
   * units around it must appear nowhere in the body.
   */
  describe("a consent unit's own activity", () => {
    /**
     * h1 with an owner, an admin and a plain member, h2 with an owner of its
     * own, and a user in neither, with counts for the Server unit, both
     * households and three users.
     */
    const arrangeUnits = async (scope: 'household' | 'server' = 'household') => {
      const [owner, admin, member, otherOwner, stranger] = await Promise.all([
        actors.user(),
        actors.user(),
        actors.user(),
        actors.user(),
        actors.user(),
      ]);
      const [{ household: h1 }, { household: h2 }] = await Promise.all([
        actors.householdWithMembers({
          owner,
          name: 'Plugin activity unit h1',
          members: [
            { actor: admin, role: 'HouseholdAdmin' },
            { actor: member, role: 'HouseholdMember' },
          ],
        }),
        actors.householdWithMembers({ owner: otherOwner, name: 'Plugin activity unit h2' }),
      ]);
      const plugin = await arrangeInventoryPlugin(db.client, { manifest: { scope } });

      await countOutboundCalls(plugin, [
        { ...SERVER_UNIT_COLUMNS, count: 2n },
        { ...householdUnitColumns(h1.id), count: 3n },
        { ...householdUnitColumns(h2.id), count: 4n },
        { ...userUnitColumns(admin.user.id), count: 5n },
        { ...userUnitColumns(member.user.id), count: 6n },
        { ...userUnitColumns(stranger.user.id), count: 7n },
      ]);

      return { admin, h1, h2, member, otherOwner, plugin, stranger };
    };

    /** The one series a unit view answers: outbound calls with no kind of consent unit, as the unit counted them. */
    const ownSeries = (count: number) => [
      {
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        points: [{ at: expect.any(String), count, errors: 1, durationMsSum: 250 }],
      },
    ];

    describe('GET /households/:householdId/plugins/:slug/activity', () => {
      const readHousehold = (actor: Caller, householdId: string, slug: string) =>
        request(baseUrl).get(`/api/households/${householdId}/plugins/${slug}/activity`).set(actor.headers);

      it("answers the household admin with h1's counts alone, naming no other household or user", async () => {
        const { admin, h1, h2, member, plugin, stranger } = await arrangeUnits();

        const response = await readHousehold(admin, h1.id, plugin.slug).expect(200);

        expect(response.body.activity).toMatchObject({
          plugin: { id: plugin.id, slug: plugin.slug },
          resolution: PluginActivityResolution.Minute,
        });
        expect(response.body.activity.series).toEqual(ownSeries(3));
        expectNamesNoUnit(response.body, [h1.id, h2.id, admin.user.id, member.user.id, stranger.user.id]);
      });

      it('refuses a member of h1 who is not an admin', async () => {
        const { h1, member, plugin } = await arrangeUnits();

        await readHousehold(member, h1.id, plugin.slug).expect(403);
      });

      // A plain member holds no household plugin rule at all, so the refusal
      // above can't tell manage from read. A key the admin scoped to reading
      // household plugins can: it reads the consent surface, and the
      // admin's own session reads the activity.
      it("refuses a key that reads household plugins but can't manage them", async () => {
        const { admin, h1, plugin } = await arrangeUnits();
        const key = await mintApiKey(baseUrl, db.client, admin, {
          slugs: ['read:plugin:household'],
          resourceType: ResourceType.HouseholdPlugin,
        });

        await readHousehold(admin, h1.id, plugin.slug).expect(200);
        await request(baseUrl)
          .get(`/api/households/${h1.id}/plugins/${plugin.slug}/consent`)
          .set(key.headers)
          .expect(200);
        await readHousehold(key, h1.id, plugin.slug).expect(403);
      });

      it("refuses h1's admin on h2's activity", async () => {
        const { admin, h2, plugin } = await arrangeUnits();

        await readHousehold(admin, h2.id, plugin.slug).expect(403);
      });

      it('answers 404 once the household is deleted', async () => {
        const { admin, h1, plugin } = await arrangeUnits();

        // The control: the household is live, so its admin reads it.
        await readHousehold(admin, h1.id, plugin.slug).expect(200);

        await db.client.household.update({ where: { id: h1.id }, data: { deletedAt: new Date() } });

        await readHousehold(admin, h1.id, plugin.slug).expect(404);
      });

      // A Server-scoped plugin has no household surface, so the read refuses
      // it as the household feature read does.
      it('refuses a Server-scoped plugin with the 422 the household feature read gives', async () => {
        const { admin, h1, plugin } = await arrangeUnits('server');

        const response = await readHousehold(admin, h1.id, plugin.slug).expect(422);
        const features = await request(baseUrl)
          .get(`/api/households/${h1.id}/plugins/${plugin.slug}/features`)
          .set(admin.headers)
          .expect(422);

        expect(response.body.code).toBe('PLUGIN_UNIT_SCOPE');
        expect(response.body.code).toBe(features.body.code);
      });
    });

    describe('GET /users/me/plugins/:slug/activity', () => {
      const readOwn = (actor: Caller, slug: string) =>
        request(baseUrl).get(`/api/users/me/plugins/${slug}/activity`).set(actor.headers);

      // Server-scoped, because user consent is legal at any plugin scope, so
      // a user unit on one has counts to read.
      it('answers a user with their own counts alone, naming no household or other user, on a Server-scoped plugin', async () => {
        const { admin, h1, h2, member, plugin, stranger } = await arrangeUnits('server');

        const response = await readOwn(member, plugin.slug).expect(200);

        expect(response.body.activity.series).toEqual(ownSeries(6));
        expectNamesNoUnit(response.body, [h1.id, h2.id, admin.user.id, member.user.id, stranger.user.id]);
      });

      // An API key acts for its owner but is not the owner, whatever its
      // scope, and only the user themself reads their own counts. The owner's
      // session is the control.
      it("refuses an API key on its owner's activity", async () => {
        const { member, plugin } = await arrangeUnits();
        const key = await mintApiKey(baseUrl, db.client, member, {
          slugs: ['read:plugin:installed'],
          resourceType: ResourceType.Plugin,
        });

        await readOwn(member, plugin.slug).expect(200);
        await readOwn(key, plugin.slug).expect(403);
      });

      // Nothing else a user reads names an uninstalled plugin, so a user with
      // none of its history gets the 404 of a slug never installed and can't
      // learn which plugins the server once ran. One with history still reads
      // it (#67).
      it('serves an uninstalled plugin to a user with history in it, and answers 404 to one without', async () => {
        const { member, otherOwner, plugin } = await arrangeUnits();
        // The control: installed, the user with no counts reads an empty report.
        await readOwn(otherOwner, plugin.slug).expect(200);

        await db.client.plugin.update({ where: { id: plugin.id }, data: { uninstalledAt: new Date() } });

        const withHistory = await readOwn(member, plugin.slug).expect(200);
        const without = await readOwn(otherOwner, plugin.slug).expect(404);
        const neverInstalled = await readOwn(otherOwner, 'no-such-plugin').expect(404);

        expect(withHistory.body.activity.series).toEqual(ownSeries(6));
        expect(without.body.code).toBe(neverInstalled.body.code);
      });
    });
  });

  it('refuses a plain user on both server reads', async () => {
    const user = await actors.user();
    const { plugin } = await arrangeActivity();

    await readActivity(user, plugin.slug).expect(403);
    await readSnapshot(user).expect(403);
  });

  // `activity` is a valid plugin slug and not reserved, so `/plugins/activity`
  // belongs to the plugin slugged `activity`. The plugin activity snapshot
  // lives at `/plugin-activity` for that reason. A one-segment literal route
  // such as `@Get('activity')` on PluginsController would capture this path;
  // the body here is the single-plugin read's, which no such route would
  // answer.
  it('leaves GET /plugins/activity to the plugin slugged activity', async () => {
    const admin = await actors.admin();
    const plugin = await arrangeInventoryPlugin(db.client, { slug: 'activity' });

    const response = await request(baseUrl).get('/api/plugins/activity').set(admin.headers).expect(200);

    expect(response.body).toEqual({
      plugin: expect.objectContaining({
        id: plugin.id,
        slug: 'activity',
        displayName: 'Inventory Fixture',
        executionMode: { effective: expect.any(String), requested: expect.any(String), override: null },
        notRunning: expect.any(Array),
        features: expect.any(Array),
      }),
    });
  });
});
