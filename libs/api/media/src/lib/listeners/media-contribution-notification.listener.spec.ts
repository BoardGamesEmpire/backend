import { NotificationType, ResourceType } from '@bge/database';
import type { NotificationsService } from '@bge/notifications-service';
import { Logger } from '@nestjs/common';
import type { MediaContributionRejectedEvent } from '../interfaces/media-contribution.interface';
import { MediaContributionNotificationListener } from './media-contribution-notification.listener';

const REJECTED: MediaContributionRejectedEvent = {
  contributedById: 'user-1',
  contributionId: 'contribution-1',
  mediaObjectId: 'media-1',
  reclaimDeadline: '2027-01-30T12:00:00.000Z',
  rejectionReason: 'blurry',
  subjectId: 'game-1',
  subjectType: ResourceType.Game,
};

describe('MediaContributionNotificationListener', () => {
  let listener: MediaContributionNotificationListener;
  let notifications: jest.Mocked<Pick<NotificationsService, 'create'>>;

  beforeEach(() => {
    notifications = { create: jest.fn().mockResolvedValue(undefined) };
    listener = new MediaContributionNotificationListener(notifications as unknown as NotificationsService);
  });

  afterEach(() => jest.restoreAllMocks());

  it('tells the contributor what was rejected, why, and until when they can reclaim it (#2081)', async () => {
    await listener.onRejected(REJECTED);

    expect(notifications.create).toHaveBeenCalledWith({
      userId: 'user-1',
      type: NotificationType.MediaContributionRejected,
      payload: {
        contributionId: 'contribution-1',
        mediaObjectId: 'media-1',
        subjectType: ResourceType.Game,
        subjectId: 'game-1',
        rejectionReason: 'blurry',
        reclaimDeadline: '2027-01-30T12:00:00.000Z',
      },
    });
  });

  it('logs a failed write rather than throwing it (#2081)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const failure = new Error('db down');
    notifications.create.mockRejectedValue(failure);

    await expect(listener.onRejected(REJECTED)).resolves.toBeUndefined();

    expect(error.mock.calls).toEqual([['Failed to notify user-1 of contribution rejection: db down', failure.stack]]);
  });
});
