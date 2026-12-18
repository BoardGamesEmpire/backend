import { SystemActorScope } from '@bge/actor-context';
import { DatabaseService } from '@bge/database';
import { describeThrown, logFailure } from '@bge/logger';
import { StorageService } from '@bge/storage';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { UploadStaging } from '../upload/upload-staging';

const SWEEP_INTERVAL_NAME = 'media-upload-sweep';
const SWEEP_INTERVAL_MS = 15 * 60 * 1000; // idle windows are hours
const SWEEP_BATCH_SIZE = 200; // bounded per tick; a backlog drains across ticks

/**
 * Removes uploads that expired before they finished (#62, #1252): the row,
 * which frees its slot among the uploader's open uploads, its staged file, and
 * any bytes finalizing stored before it failed. Also removes staged files that
 * no upload owns, once they are older than an idle window.
 *
 * Worker-only, where `ScheduleModule` and `MediaSweepModule` are loaded. It
 * runs inline on the interval, so two workers may sweep at once: each row is
 * deleted only while it is still expired, and only the sweep whose delete
 * took it goes on to remove its files.
 */
@Injectable()
export class MediaUploadSweepService {
  private readonly logger = new Logger(MediaUploadSweepService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly staging: UploadStaging,
    private readonly storage: StorageService,
    private readonly settings: MediaUploadSettings,
    private readonly systemActorScope: SystemActorScope,
  ) {}

  @Interval(SWEEP_INTERVAL_NAME, SWEEP_INTERVAL_MS)
  async sweepOnInterval(): Promise<void> {
    await this.systemActorScope.run('media-upload-sweep', () => this.sweep());
  }

  /** One pass. Public for tests and admin tooling; assumes an actor scope is active. */
  async sweep(now = new Date()): Promise<{ expired: number; orphans: number }> {
    const expired = await this.sweepExpired(now);
    const orphans = await this.sweepOrphans(now);

    if (expired > 0 || orphans > 0) {
      this.logger.log(`Swept ${expired} expired upload(s) and ${orphans} orphaned staged file(s)`);
    }

    return { expired, orphans };
  }

  private async sweepExpired(now: Date): Promise<number> {
    const rows = await this.db.mediaUpload.findMany({
      where: { expiresAt: { lt: now } },
      select: { id: true, targetDriverSlug: true, targetDriverKey: true },
      take: SWEEP_BATCH_SIZE,
    });

    let swept = 0;
    for (const { id, targetDriverSlug, targetDriverKey } of rows) {
      // Touched since it was read, or taken by another worker's sweep: its
      // files are not this sweep's to remove.
      const { count } = await this.db.mediaUpload.deleteMany({ where: { id, expiresAt: { lt: now } } });
      if (count === 0) {
        continue;
      }

      swept++;
      await this.removeStaged(id);

      if (targetDriverSlug !== null && targetDriverKey !== null) {
        await this.storage
          .delete({ driverSlug: targetDriverSlug, driverKey: targetDriverKey })
          .catch((error: unknown) =>
            logFailure(
              this.logger,
              `Expired upload ${id} left bytes at ${targetDriverSlug}/${targetDriverKey} that could not be deleted; manual cleanup needed`,
              error,
            ),
          );
      }
    }

    return swept;
  }

  private async sweepOrphans(now: Date): Promise<number> {
    const { idleExpiryMs } = await this.settings.read();
    const stale = await this.staging.listStagedIds(new Date(now.getTime() - idleExpiryMs));
    if (stale.length === 0) {
      return 0;
    }

    const owned = await this.db.mediaUpload.findMany({ where: { id: { in: stale } }, select: { id: true } });
    const ownedIds = new Set(owned.map(({ id }) => id));
    const orphans = stale.filter((id) => !ownedIds.has(id));

    for (const id of orphans) {
      await this.removeStaged(id);
    }

    return orphans.length;
  }

  private async removeStaged(id: string): Promise<void> {
    await this.staging
      .remove(id)
      .catch((error: unknown) =>
        this.logger.warn(`The staged file of upload ${id} could not be removed: ${describeThrown(error)}`),
      );
  }
}
