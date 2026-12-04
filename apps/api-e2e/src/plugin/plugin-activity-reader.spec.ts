import type { DatabaseService, Plugin } from '@bge/database';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import type { PluginFeatureStateService } from '@bge/plugin';
import { bucketStart, PluginActivityReader } from '@bge/plugin';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { ActivityUnitColumns } from './plugin-activity-fixtures';
import { householdUnitColumns, SERVER_UNIT_COLUMNS, userUnitColumns } from './plugin-activity-fixtures';
import { pluginRowData } from './plugin-row-fixtures';

/** One seeded bucket: an outbound call to `api.example.com`, in the minute five minutes ago, unless it says otherwise. */
interface SeededBucket extends ActivityUnitColumns {
  readonly count: bigint;
  readonly resolution?: PluginActivityResolution;
}

/**
 * What the plugin activity reader's `groupBy` does in Postgres (#67).
 *
 * The server view must sum every household into one Household series and
 * every user into one User series, so no series can name a unit; a
 * household's view must read that household's buckets and no other's. The
 * grouping and the filter run in SQL, so a mocked database can't show either.
 * The reader runs here on the test's own client, outside the API, and reads
 * buckets the spec writes directly.
 */
describe("the plugin activity reader's grouping (#67)", () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;
  let reader: PluginActivityReader;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    // The grouping reads never resolve feature state; only the plugin activity snapshot does.
    reader = new PluginActivityReader(db.client as unknown as DatabaseService, {} as PluginFeatureStateService);
  });

  afterAll(async () => {
    await db.close();
  });

  /** A plugin with buckets for the Server unit, households h1 and h2, and user u1, in one minute. */
  const arrange = async (now: Date): Promise<{ h1: string; minute: Date; plugin: Plugin }> => {
    const owner = await actors.user();
    const [{ household: h1 }, { household: h2 }] = await Promise.all([
      actors.householdWithMembers({ owner, name: 'Plugin activity reader h1' }),
      actors.householdWithMembers({ owner, name: 'Plugin activity reader h2' }),
    ]);
    const u1 = owner.user.id;
    const plugin = await db.client.plugin.create({ data: pluginRowData() });
    const minute = bucketStart(new Date(now.getTime() - 5 * 60_000), PluginActivityResolution.Minute);

    const seeded: SeededBucket[] = [
      { ...SERVER_UNIT_COLUMNS, count: 2n },
      { ...householdUnitColumns(h1.id), count: 3n },
      { ...householdUnitColumns(h2.id), count: 4n },
      { ...userUnitColumns(u1), count: 1n },
      // Another resolution of h1's: a minute read must leave it out.
      { ...householdUnitColumns(h1.id), count: 100n, resolution: PluginActivityResolution.Hour },
    ];

    await db.client.pluginActivityBucket.createMany({
      data: seeded.map((bucket) => ({
        pluginId: plugin.id,
        scopeType: bucket.scopeType,
        scopeId: bucket.scopeId,
        householdId: bucket.householdId,
        userId: bucket.userId,
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        resolution: bucket.resolution ?? PluginActivityResolution.Minute,
        bucketStart:
          bucket.resolution === PluginActivityResolution.Hour
            ? bucketStart(minute, PluginActivityResolution.Hour)
            : minute,
        count: bucket.count,
      })),
    });

    return { plugin, h1: h1.id, minute };
  };

  it('sums each kind of consent unit on the server view, households h1 and h2 together (#67)', async () => {
    const now = new Date();
    const { plugin, minute } = await arrange(now);

    const report = await reader.readBySlug(plugin.slug, { kind: 'server' }, {}, now);

    expect(report.resolution).toBe(PluginActivityResolution.Minute);
    expect(report.series).toEqual([
      {
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        scopeType: PluginGrantScope.Server,
        points: [{ at: minute, count: 2, errors: 0, durationMsSum: 0 }],
      },
      {
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        scopeType: PluginGrantScope.Household,
        points: [{ at: minute, count: 7, errors: 0, durationMsSum: 0 }],
      },
      {
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        scopeType: PluginGrantScope.User,
        points: [{ at: minute, count: 1, errors: 0, durationMsSum: 0 }],
      },
    ]);
  });

  it("reads only household h1's own counts on h1's view (#67)", async () => {
    const now = new Date();
    const { plugin, h1, minute } = await arrange(now);

    const report = await reader.readBySlug(
      plugin.slug,
      { kind: 'unit', unit: { scopeType: 'Household', householdId: h1 } },
      {},
      now,
    );

    expect(report.series).toEqual([
      {
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        points: [{ at: minute, count: 3, errors: 0, durationMsSum: 0 }],
      },
    ]);
  });
});
