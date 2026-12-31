import { NotificationType } from '@bge/database';
import { LogsFailure } from '@bge/logger';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { MediaContributionEvents } from '../constants/media-contribution-events.constant';
import type { MediaContributionRejectedEvent } from '../interfaces/media-contribution.interface';

@Injectable()
export class MediaContributionNotificationListener {
  constructor(private readonly notifications: NotificationsService) {}

  @OnEvent(MediaContributionEvents.Rejected, { async: true })
  @LogsFailure(
    ({ contributedById }: MediaContributionRejectedEvent) =>
      `Failed to notify ${contributedById} of contribution rejection`,
  )
  async onRejected(event: MediaContributionRejectedEvent): Promise<void> {
    await this.notifications.create({
      userId: event.contributedById,
      type: NotificationType.MediaContributionRejected,
      payload: {
        contributionId: event.contributionId,
        mediaObjectId: event.mediaObjectId,
        subjectType: event.subjectType,
        subjectId: event.subjectId,
        rejectionReason: event.rejectionReason,
        reclaimDeadline: event.reclaimDeadline,
      },
    });
  }
}
