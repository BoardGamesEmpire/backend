import type { DatabaseService } from '@bge/database';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import { PluginActivityRetentionService } from '@bge/plugin/retention';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeActivityPlugin } from './plugin-activity-fixtures';

/** The sweep's clock: mid-minute, mid-hour, so every cutoff falls inside a bucket. */
const NOW = new Date('2026-12-01T13:47:22.512Z');

/**
 * Per resolution, the oldest bucket the sweep keeps at {@link NOW} and the
 * newest it deletes: the bucket holding now minus the retention (24 hours,
 * 30 days, 365 days), and the one just before it. Written out rather than
 * computed, so the code's own cutoff isn't what checks it.
 */
const EDGES: readonly {
  readonly gone: string;
  readonly kept: string;
  readonly resolution: PluginActivityResolution;
}[] = [
  { resolution: PluginActivityResolution.Minute, kept: '2026-11-30T13:47:00.000Z', gone: '2026-11-30T13:46:00.000Z' },
  { resolution: PluginActivityResolution.Hour, kept: '2026-11-01T13:00:00.000Z', gone: '2026-11-01T12:00:00.000Z' },
  { resolution: PluginActivityResolution.Day, kept: '2025-12-01T00:00:00.000Z', gone: '2025-11-30T00:00:00.000Z' },
];

/**
 * The plugin activity retention sweep against Postgres (#67): the delete each
 * resolution runs, at its real cutoff. The service runs on the test's own
 * client, outside the worker; `runSweep` takes the clock, so the edges are
 * exact.
 */
describe('the plugin activity retention sweep (#67)', () => {
  let db: TestDatabase;
  let sweep: PluginActivityRetentionService;

  beforeAll(() => {
    db = createTestDatabase();
    // runSweep never opens an actor scope: only the interval's entry does.
    const noScope = {} as ConstructorParameters<typeof PluginActivityRetentionService>[1];
    sweep = new PluginActivityRetentionService(db.client as unknown as DatabaseService, noScope);
  });

  afterAll(async () => {
    await db.close();
  });

  /** The bucket starts left for a resolution, oldest first, as ISO instants. */
  const startsLeft = async (pluginId: string, resolution: PluginActivityResolution): Promise<string[]> => {
    const rows = await db.client.pluginActivityBucket.findMany({
      where: { pluginId, resolution },
      select: { bucketStart: true },
      orderBy: { bucketStart: 'asc' },
    });

    return rows.map((row) => row.bucketStart.toISOString());
  };

  it.each(EDGES)(
    'deletes the $resolution bucket just past retention and keeps the one at its edge (#67)',
    async ({ resolution, kept, gone }) => {
      const plugin = await arrangeActivityPlugin(db);
      await db.client.pluginActivityBucket.createMany({
        data: [gone, kept].map((start) => ({
          pluginId: plugin.id,
          scopeType: PluginGrantScope.Server,
          scopeId: '',
          counter: PluginActivityCounter.OutboundCall,
          label: 'api.example.com',
          resolution,
          bucketStart: new Date(start),
          count: 1n,
        })),
      });

      await expect(sweep.runSweep(NOW)).resolves.toEqual({ deleted: 1 });

      expect(await startsLeft(plugin.id, resolution)).toEqual([kept]);
    },
  );

  // Each resolution has its own retention: a Day bucket a year old is kept
  // while a Minute bucket two days old goes, in the same sweep (#67).
  it('applies each resolution its own retention in one sweep (#67)', async () => {
    const plugin = await arrangeActivityPlugin(db);
    const twoDaysAgo = new Date('2026-11-29T13:00:00.000Z');
    await db.client.pluginActivityBucket.createMany({
      data: Object.values(PluginActivityResolution).map((resolution) => ({
        pluginId: plugin.id,
        scopeType: PluginGrantScope.Server,
        scopeId: '',
        counter: PluginActivityCounter.OutboundCall,
        label: 'api.example.com',
        resolution,
        bucketStart: resolution === PluginActivityResolution.Day ? new Date('2026-11-29T00:00:00.000Z') : twoDaysAgo,
        count: 1n,
      })),
    });

    await expect(sweep.runSweep(NOW)).resolves.toEqual({ deleted: 1 });

    expect(await startsLeft(plugin.id, PluginActivityResolution.Minute)).toEqual([]);
    expect(await startsLeft(plugin.id, PluginActivityResolution.Hour)).toEqual([twoDaysAgo.toISOString()]);
    expect(await startsLeft(plugin.id, PluginActivityResolution.Day)).toEqual(['2026-11-29T00:00:00.000Z']);
  });
});
