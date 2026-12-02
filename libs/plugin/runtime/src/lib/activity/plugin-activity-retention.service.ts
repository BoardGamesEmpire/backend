import { SystemActorScope } from '@bge/actor-context';
import { DatabaseService, PluginActivityResolution } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { retentionCutoff } from './plugin-activity.buckets';

const SWEEP_INTERVAL_NAME = 'plugin-activity-retention-sweep';
const SWEEP_INTERVAL_MS = 60 * 60 * 1000; // hourly; the shortest retention is a day

/**
 * Hard-deletes plugin activity buckets (#67) once they outlive their
 * resolution's retention (`PLUGIN_ACTIVITY_RETENTION_MS`). Worker-only (where
 * ScheduleModule is present) so it runs once, inside a `system` actor scope.
 *
 * Retention is a fixed constant per resolution, not a setting, so each hourly
 * pass deletes only about an hour's worth of rows and needs no batching. A
 * backlog builds only while the worker is down. The delete runs by
 * (resolution, bucket start), which the table's index covers.
 */
@Injectable()
export class PluginActivityRetentionService {
  private readonly logger = new Logger(PluginActivityRetentionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly systemActorScope: SystemActorScope,
  ) {}

  @Interval(SWEEP_INTERVAL_NAME, SWEEP_INTERVAL_MS)
  async sweepOnInterval(): Promise<void> {
    await this.systemActorScope.run(SWEEP_INTERVAL_NAME, () => this.runSweep(new Date()));
  }

  /** Public for tests and admin tooling. */
  async runSweep(now: Date): Promise<{ deleted: number }> {
    let deleted = 0;

    for (const resolution of Object.values(PluginActivityResolution)) {
      const { count } = await this.db.pluginActivityBucket.deleteMany({
        where: { resolution, bucketStart: { lt: retentionCutoff(resolution, now) } },
      });

      deleted += count;
    }

    if (deleted > 0) {
      this.logger.log(`Plugin activity retention sweep deleted ${deleted} expired bucket(s)`);
    }

    return { deleted };
  }
}
