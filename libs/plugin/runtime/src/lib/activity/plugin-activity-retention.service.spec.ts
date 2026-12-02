import type { SystemActorScope } from '@bge/actor-context';
import { PluginActivityResolution } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { PluginActivityRetentionService } from './plugin-activity-retention.service';

describe('PluginActivityRetentionService (#67)', () => {
  let db: MockDatabaseService;
  let systemActorScope: jest.Mocked<Pick<SystemActorScope, 'run'>>;
  let service: PluginActivityRetentionService;

  const now = new Date('2026-12-01T13:47:22.512Z');

  beforeEach(() => {
    db = createMockDatabaseService();
    db.pluginActivityBucket.deleteMany.mockResolvedValue({ count: 0 } as never);
    systemActorScope = {
      run: jest.fn((_reason: string, fn: () => unknown) => Promise.resolve(fn())),
    } as unknown as jest.Mocked<Pick<SystemActorScope, 'run'>>;
    service = new PluginActivityRetentionService(db as never, systemActorScope as unknown as SystemActorScope);
  });

  it('deletes each resolution past its own retention and sums the counts', async () => {
    db.pluginActivityBucket.deleteMany
      .mockResolvedValueOnce({ count: 5 } as never)
      .mockResolvedValueOnce({ count: 3 } as never)
      .mockResolvedValueOnce({ count: 1 } as never);

    const result = await service.runSweep(now);

    expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledTimes(3);
    expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledWith({
      where: {
        resolution: PluginActivityResolution.Minute,
        bucketStart: { lt: new Date('2026-11-30T13:47:00.000Z') },
      },
    });
    expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledWith({
      where: {
        resolution: PluginActivityResolution.Hour,
        bucketStart: { lt: new Date('2026-11-01T13:00:00.000Z') },
      },
    });
    expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledWith({
      where: {
        resolution: PluginActivityResolution.Day,
        bucketStart: { lt: new Date('2025-12-01T00:00:00.000Z') },
      },
    });
    expect(result).toEqual({ deleted: 9 });
  });

  it('reports zero when nothing has expired', async () => {
    await expect(service.runSweep(now)).resolves.toEqual({ deleted: 0 });
  });

  it('runs the interval sweep inside a system actor scope', async () => {
    await service.sweepOnInterval();

    expect(systemActorScope.run).toHaveBeenCalledWith('plugin-activity-retention-sweep', expect.any(Function));
    expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledTimes(3);
  });
});
