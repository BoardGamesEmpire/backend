import { JobType, NotificationType } from '@bge/database';
import { t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { NotificationsService } from './notifications.service';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let db: MockDatabaseService;

  beforeEach(async () => {
    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [NotificationsService],
    });

    service = module.get(NotificationsService);
    db = mockDb;
  });

  afterEach(() => jest.clearAllMocks());

  it('should be defined', () => {
    expect(service).toBeTruthy();
  });

  it('persists a typed create with its type-specific payload', async () => {
    db.notification.create.mockResolvedValue({} as never);

    // Payload is checked against GameImportedPayload — a foreign field here
    // (e.g. `eventId`) would fail to compile.
    await service.create({
      userId: 'user-1',
      type: NotificationType.GameImported,
      payload: { gameId: 'g-1', gameTitle: 'Catan', thumbnail: null, jobId: 'j-1', batchId: 'b-1' },
    });

    expect(db.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        type: NotificationType.GameImported,
        payload: expect.objectContaining({ gameId: 'g-1', gameTitle: 'Catan' }),
      }),
    });
  });

  // A caller writing under a row lock passes its transaction, so the
  // notification commits or rolls back with what it read (#1649).
  it("writes a create through the caller's transaction when given one", async () => {
    const tx = { notification: { create: jest.fn().mockResolvedValue({}) } };

    await service.create(
      {
        userId: 'user-1',
        type: NotificationType.FriendRequestReceived,
        payload: { friendshipId: 'f-1', requesterId: 'user-2', requesterName: 'Riley' },
      },
      tx as never,
    );

    expect(tx.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'user-1', type: NotificationType.FriendRequestReceived }),
    });
    expect(db.notification.create).not.toHaveBeenCalled();
  });

  // A listener that records whom it has considered writes the two together, so
  // the batch commits or rolls back with that record (#1551).
  it("writes a batch through the caller's transaction when given one", async () => {
    const tx = { notification: { createMany: jest.fn().mockResolvedValue({ count: 1 }) } };

    await service.createMany(
      [
        {
          userId: 'user-1',
          type: NotificationType.EventChatMention,
          payload: {
            authorId: 'user-2',
            authorName: 'Riley',
            chatMessageId: 'message-1',
            chatMessageSequence: 7,
            eventId: 'event-1',
            eventTitle: 'Game night',
            mentionedAfterRead: false,
          },
        },
      ],
      tx as never,
    );

    expect(tx.notification.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId: 'user-1', type: NotificationType.EventChatMention })],
    });
    expect(db.notification.createMany).not.toHaveBeenCalled();
  });

  it('persists a batch of typed creates', async () => {
    db.notification.createMany.mockResolvedValue({ count: 1 } as never);

    await service.createMany([
      {
        userId: 'user-1',
        type: NotificationType.ImportFailed,
        payload: {
          jobType: JobType.GameImport,
          jobId: 'j-1',
          batchId: 'b-1',
          gatewayId: 'gw-1',
          externalId: 'x-1',
          origin: 'Requested',
          errorCode: 'GATEWAY_ERROR',
          error: t('errors.game_import.failure.gateway_error'),
        },
      },
    ]);

    expect(db.notification.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ userId: 'user-1', type: NotificationType.ImportFailed })],
      }),
    );
  });
});
