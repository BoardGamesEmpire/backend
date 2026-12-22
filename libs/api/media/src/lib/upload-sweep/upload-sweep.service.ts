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
// One row's delete plus one storage delete; long enough for a slow storage
// driver, short enough that a stuck one doesn't hold the row's lock for long.
const SWEEP_ROW_TRANSACTION_TIMEOUT_MS = 30_000;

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
 *
 * Each row goes in its own short transaction: the row's delete, then the
 * delete of the bytes its locator names. A storage delete that fails rolls
 * the row back, so the upload keeps its locator for the next sweep rather
 * than leaving bytes nothing points at. Holding the row's lock meanwhile
 * makes a finalize racing the sweep wait, then fail and compensate, so the
 * sweep never deletes bytes a committed media points at (#1252).
 */
@Injectable()
export class MediaUploadSweepService {
  private readonly logger = new Logger(MediaUploadSweepService.name);

  /**
   * The last id of the previous tick's batch when that batch was full, where
   * the next tick starts. Kept in memory: a restart only starts over.
   */
  private resumeAfterId: string | null = null;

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

  /**
   * Sweeps the next batch of expired uploads, by id. A row that can't be swept
   * stays expired, so reading from the start every tick would let a full batch
   * of them hold back every row behind it. Each tick goes on from the last one
   * instead, and starts over once it reaches the end, which tries the failed
   * rows again (#1252).
   */
  private async sweepExpired(now: Date): Promise<number> {
    const rows = await this.db.mediaUpload.findMany({
      where: { expiresAt: { lt: now }, ...(this.resumeAfterId !== null && { id: { gt: this.resumeAfterId } }) },
      select: { id: true, targetDriverSlug: true, targetDriverKey: true },
      orderBy: { id: 'asc' },
      take: SWEEP_BATCH_SIZE,
    });
    this.resumeAfterId = rows.length === SWEEP_BATCH_SIZE ? rows[rows.length - 1].id : null;

    let swept = 0;
    for (const row of rows) {
      if (await this.sweepExpiredRow(row, now)) {
        swept++;
        await this.removeStaged(row.id); // after commit: the row no longer claims it
      }
    }

    return swept;
  }

  /** Whether this sweep took the row and deleted the bytes it names. */
  private async sweepExpiredRow(
    row: { id: string; targetDriverKey: string | null; targetDriverSlug: string | null },
    now: Date,
  ): Promise<boolean> {
    const { id, targetDriverSlug, targetDriverKey } = row;

    try {
      return await this.db.$transaction(
        async (tx) => {
          // Touched or claimed since it was read, or taken by another worker's
          // sweep: its files are not this sweep's to remove. The locator read
          // is part of the guard, so the bytes deleted below are the ones the
          // row named when it was deleted; a claim made since leaves it for
          // the next sweep, which reads the new locator (#1252).
          const { count } = await tx.mediaUpload.deleteMany({
            where: { id, expiresAt: { lt: now }, targetDriverSlug, targetDriverKey },
          });
          if (count === 0) {
            return false;
          }

          if (targetDriverSlug !== null && targetDriverKey !== null) {
            await this.storage.delete({ driverSlug: targetDriverSlug, driverKey: targetDriverKey });
          }

          return true;
        },
        { timeout: SWEEP_ROW_TRANSACTION_TIMEOUT_MS },
      );
    } catch (error) {
      logFailure(
        this.logger,
        `Expired upload ${id} (bytes at ${targetDriverSlug ?? '-'}/${targetDriverKey ?? '-'}) could not be swept; it stays for the next sweep`,
        error,
      );

      return false;
    }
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
