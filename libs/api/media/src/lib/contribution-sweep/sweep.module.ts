import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { StorageModule } from '@bge/storage';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { MediaQueueNames } from '../constants/media-queue.constants';
import { MediaUploadSweepService } from '../upload-sweep/upload-sweep.service';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { UploadStaging } from '../upload/upload-staging';
import { MediaContributionPurgeProcessor } from './purge.processor';
import { MediaContributionPurgeService } from './purge.service';
import { MediaContributionSweepService } from './sweep.service';

/**
 * Worker-only. Hosts the periodic sweep dispatcher (@Interval) and the purge
 * processor for the same queue — registering it here enables both enqueue and
 * consume — and the expired-upload sweep (#62), which runs inline on its own
 * interval. Requires the host to register ScheduleModule.forRoot() + a global
 * ClsModule (the worker does both), and to load `mediaConfig` in a global
 * ConfigModule, which `UploadStaging` reads the media root from.
 */
@Module({
  imports: [
    AuditContextModule,
    DatabaseModule,
    StorageModule,
    NotificationsServiceModule,
    BullModule.registerQueue({ name: MediaQueueNames.ContributionSweep }),
  ],
  providers: [
    MediaContributionSweepService,
    MediaContributionPurgeService,
    MediaContributionPurgeProcessor,
    MediaUploadSettings,
    UploadStaging,
    MediaUploadSweepService,
  ],
  exports: [MediaContributionSweepService],
})
export class MediaSweepModule {}
