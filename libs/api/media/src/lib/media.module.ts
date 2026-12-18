import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { QuotaModule } from '@bge/quota';
import { ServicesModule } from '@bge/services';
import { StorageModule } from '@bge/storage';
import { Module } from '@nestjs/common';
import { MediaLinkService } from './link/link.service';
import { MediaContributionNotificationListener } from './listeners/media-contribution-notification.listener';
import { MediaContributionController } from './media-contribution.controller';
import { MediaContributionService } from './media-contribution.service';
import { MediaObjectController } from './media-object.controller';
import { MediaObjectService } from './media-object.service';
import { MediaStreamController } from './media-stream.controller';
import { TusUploadController } from './tus/tus-upload.controller';
import { TusUploadServer } from './tus/tus-upload.server';
import { TusUploadStore } from './tus/tus-upload.store';
import { MediaUploadSettings } from './upload/media-upload-settings';
import { MediaUploadService } from './upload/media-upload.service';
import { UploadStaging } from './upload/upload-staging';

@Module({
  imports: [
    DatabaseModule,
    StorageModule,
    QuotaModule,
    ServicesModule,
    NotificationsServiceModule,
    // Supplies AuditContextService to the controller-scoped
    // StorageExceptionFilter, which reads the request locale to translate its copy.
    // No provider in this module injects it directly, so the need is easy to miss.
    AuditContextModule,
  ],
  controllers: [MediaStreamController, MediaObjectController, MediaContributionController, TusUploadController],
  providers: [
    MediaObjectService,
    MediaContributionService,
    MediaLinkService,
    MediaContributionNotificationListener,
    MediaUploadSettings,
    MediaUploadService,
    UploadStaging,
    TusUploadStore,
    TusUploadServer,
  ],
  exports: [MediaObjectService, MediaContributionService, MediaLinkService, UploadStaging],
})
export class MediaModule {}
