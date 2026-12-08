import type { Prisma } from '@bge/database';
import { Action, NotificationType, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { UNDESCRIBED_NOTIFICATION, describeNotification } from '@bge/notifications-service';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { encodeKeysetCursor, keysetOlderThan } from '@bge/shared';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { UserNotificationsService } from './user-notifications.service';

/** Stands in for the caller's ceiling, so each assertion can tell it from the read's own clauses. */
const COND = { id: 'within-the-ceiling' };

const CREATED_AT = new Date('2026-11-28T12:00:00.000Z');
const EVENT = { eventId: 'event-1', eventTitle: 'Game night' };

/** Its message as the JSON column gives it back: the marker's fields, without its class. */
const IMPORT_FAILED: Prisma.JsonObject = {
  batchId: 'batch-1',
  error: JSON.parse(JSON.stringify(t('errors.game_import.failure.not_found'))),
};

/** Payload text no log line may carry (#1608). */
const PAYLOAD_TEXT = 'Surprise party for Robin';

/**
 * What describing the row really throws, so a log assertion holds the exact
 * line and a doubled or wrong suffix fails it (#1426).
 */
function thrownDescribing(type: string, payload: unknown): Error {
  try {
    describeNotification(type as NotificationType, payload as never);
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }

  throw new Error(`Describing a ${type} notification was expected to throw an Error`);
}

/** Rows with nothing to make a message from (#1608). */
const UNDESCRIBABLE_ROWS = [
  { name: 'a null payload', type: NotificationType.EventCreated, payload: null },
  {
    name: 'a payload lacking a needed field',
    type: NotificationType.EventCreated,
    payload: { eventTitle: PAYLOAD_TEXT },
  },
  // Prisma refuses an enum value it doesn't know on read today. This case holds
  // the guard for when the column is no longer an enum (#1604).
  { name: 'a type outside the enum (#1604)', type: 'OutsideTheEnum', payload: { eventTitle: PAYLOAD_TEXT } },
];

/** One unread notification row, of any type and payload. */
function notificationRow(row: { id?: string; payload: Prisma.JsonValue; type: string }) {
  return {
    id: 'n-1',
    userId: 'user-1',
    read: false,
    readAt: null,
    createdAt: CREATED_AT,
    ...row,
    // The cast lets a case use a type outside the enum (#1604).
    type: row.type as NotificationType,
  };
}

describe('UserNotificationsService', () => {
  let service: UserNotificationsService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([COND]);

    const ctx = await createTestingModuleWithDb({
      providers: [
        UserNotificationsService,
        // The REAL composer over the mocked ability service, so the where-clause
        // assertions below test the merge the read actually depends on.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(UserNotificationsService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('getUnread', () => {
    beforeEach(() => {
      db.notification.findMany.mockResolvedValue([]);
    });

    it('caps the read to the most-recent 100 unread rows', async () => {
      await service.getUnread('user-1');

      expect(db.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { createdAt: 'desc' }, take: 100 }),
      );
    });

    // The scope is the user's own unread notifications, and the ceiling only
    // clips it: an API key pinned to one notification lists that one alone.
    it("composes the user's own unread notifications with the caller's read ceiling", async () => {
      await service.getUnread('user-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Notification, Action.read);
      expect(db.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', read: false, AND: [COND] } }),
      );
    });

    // What a notification says and opens comes from its type and payload, so
    // the read asks for nothing more (#1608).
    it('selects no more than it did before its rows were described (#1608)', async () => {
      await service.getUnread('user-1');

      expect(db.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: { id: true, type: true, read: true, payload: true, createdAt: true } }),
      );
    });

    it('carries no readAt (#1608)', async () => {
      db.notification.findMany.mockResolvedValue([
        notificationRow({ type: NotificationType.EventCreated, payload: EVENT }),
      ]);

      await expect(service.getUnread('user-1')).resolves.toStrictEqual([
        {
          id: 'n-1',
          type: NotificationType.EventCreated,
          read: false,
          payload: EVENT,
          createdAt: CREATED_AT,
          message: { title: t('notifications.event_created.title', { eventTitle: 'Game night' }) },
          target: { kind: 'event', eventId: 'event-1' },
        },
      ]);
    });
  });

  // Both reads say what each notification says and opens (#1608).
  describe.each([
    { read: 'getUnread', rowsOf: () => service.getUnread('user-1') },
    { read: 'list', rowsOf: async () => (await service.list('user-1', { pageSize: 25 })).rows },
  ])('what the rows of $read say and open (#1608)', ({ rowsOf }) => {
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => errorSpy.mockRestore());

    it('adds the message and the target beside the stored fields', async () => {
      db.notification.findMany.mockResolvedValue([
        notificationRow({ type: NotificationType.EventCancelled, payload: { ...EVENT, reason: 'Snow' } }),
      ]);

      const [row] = await rowsOf();

      expect(row).toEqual(
        expect.objectContaining({
          id: 'n-1',
          type: NotificationType.EventCancelled,
          read: false,
          payload: { ...EVENT, reason: 'Snow' },
          createdAt: CREATED_AT,
          message: {
            title: t('notifications.event_cancelled.title', { eventTitle: 'Game night' }),
            body: t('notifications.event_cancelled.body', { reason: 'Snow' }),
          },
          target: { kind: 'event', eventId: 'event-1' },
        }),
      );
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('leaves the target key out of a row with nothing to open', async () => {
      db.notification.findMany.mockResolvedValue([
        notificationRow({ type: NotificationType.EventDeleted, payload: EVENT }),
      ]);

      const [row] = await rowsOf();

      expect(row.message).toEqual({ title: t('notifications.event_deleted.title', { eventTitle: 'Game night' }) });
      expect(row).not.toHaveProperty('target');
    });

    // One row that can't be described costs that row its message, not the
    // reader the rest of the list.
    it.each(UNDESCRIBABLE_ROWS)(
      'gives $name the generic title and nothing to open, and still describes the row beside it',
      async (odd) => {
        db.notification.findMany.mockResolvedValue([
          notificationRow({ id: 'n-2', type: odd.type, payload: odd.payload }),
          notificationRow({ type: NotificationType.EventCreated, payload: EVENT }),
        ]);

        const [undescribed, described] = await rowsOf();

        expect(undescribed).toEqual(
          expect.objectContaining({
            id: 'n-2',
            type: odd.type,
            payload: odd.payload,
            message: UNDESCRIBED_NOTIFICATION.message,
          }),
        );
        expect(undescribed.message).toEqual({ title: t('notifications.unknown.title') });
        expect(undescribed).not.toHaveProperty('target');
        expect(described.message).toEqual({
          title: t('notifications.event_created.title', { eventTitle: 'Game night' }),
        });
        expect(described.target).toEqual({ kind: 'event', eventId: 'event-1' });
      },
    );

    // A payload can hold names and addresses, so the log names the row alone.
    // The error's message rides in the line and the stack goes over as text:
    // nestjs-pino drops an Error object (#1426).
    it.each(UNDESCRIBABLE_ROWS)(
      'logs $name by row id and type, with the stack and without the payload',
      async ({ type, payload }) => {
        db.notification.findMany.mockResolvedValue([notificationRow({ id: 'n-2', type, payload })]);

        const thrown = thrownDescribing(type, payload);

        await rowsOf();

        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not describe notification n-2 of type ${type}: ${thrown.message}`,
            expect.stringMatching(/^TypeError: [^]*\n\s+at .*describeNotification/),
          ],
        ]);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(PAYLOAD_TEXT);
      },
    );

    // `/unread` is polled, so a row that can never be described would otherwise
    // fill the log.
    it('logs one error per type, and further failures of that type at debug without the stack', async () => {
      const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const undescribable = (id: string, type: NotificationType) => notificationRow({ id, type, payload: null });
      db.notification.findMany.mockResolvedValue([
        undescribable('n-2', NotificationType.EventCreated),
        undescribable('n-3', NotificationType.EventCreated),
        undescribable('n-4', NotificationType.EventDeleted),
      ]);

      const createdFailure = thrownDescribing(NotificationType.EventCreated, null);
      const deletedFailure = thrownDescribing(NotificationType.EventDeleted, null);

      await rowsOf();
      await rowsOf();

      expect(errorSpy.mock.calls.map(([line]) => line)).toEqual([
        `Could not describe notification n-2 of type EventCreated: ${createdFailure.message}`,
        `Could not describe notification n-4 of type EventDeleted: ${deletedFailure.message}`,
      ]);
      expect(debugSpy.mock.calls.filter(([line]) => String(line).startsWith('Could not describe'))).toEqual([
        ['Could not describe notification n-3 of type EventCreated'],
        ['Could not describe notification n-2 of type EventCreated'],
        ['Could not describe notification n-3 of type EventCreated'],
        ['Could not describe notification n-4 of type EventDeleted'],
      ]);
      debugSpy.mockRestore();
    });
  });

  describe('list (#1597)', () => {
    /** Rows as the read selects them, newest first, one second apart. */
    const rows = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `n-${String(count - index).padStart(3, '0')}`,
        userId: 'user-1',
        type: NotificationType.ImportFailed,
        read: index % 2 === 0,
        readAt: index % 2 === 0 ? new Date(Date.UTC(2026, 10, 27, 13, 0, 0)) : null,
        payload: IMPORT_FAILED,
        createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, count - index)),
      }));

    beforeEach(() => {
      db.notification.findMany.mockResolvedValue([]);
    });

    // One extra row tells the read whether a next page exists without a
    // count; the order matches keysetOlderThan's tie-break on id (#1597).
    it("composes the user's own notifications with the actor's read ceiling, newest first, one row past the page", async () => {
      await service.list('user-1', { pageSize: 25 });

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Notification, Action.read);
      expect(db.notification.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', AND: [COND] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 26,
        select: { id: true, type: true, read: true, readAt: true, payload: true, createdAt: true },
      });
    });

    // The cursor clause sits inside the scope's AND, beside the ceiling: it
    // narrows the set, and never replaces the ceiling or escapes it (#1597).
    it('puts the cursor clause beside the ceiling, inside the composed AND', async () => {
      const position = { createdAt: new Date('2026-11-27T12:00:00.000Z'), id: 'n-050' };

      await service.list('user-1', { after: position, pageSize: 25 });

      expect(db.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', AND: [keysetOlderThan(position), COND] } }),
      );
    });

    it('maps readAt through and cuts the extra row into a next cursor (#1597, #1608)', async () => {
      db.notification.findMany.mockResolvedValue(rows(26));

      const page = await service.list('user-1', { pageSize: 25 });

      expect(page.rows).toHaveLength(25);
      expect(page.rows[0]).toStrictEqual({
        id: 'n-026',
        type: NotificationType.ImportFailed,
        read: true,
        readAt: new Date('2026-11-27T13:00:00.000Z'),
        payload: IMPORT_FAILED,
        createdAt: new Date('2026-11-27T12:00:26.000Z'),
        message: {
          title: t('notifications.import_failed.title'),
          body: IMPORT_FAILED.error,
        },
        target: { kind: 'importBatch', batchId: 'batch-1' },
      });
      expect(page.rows[1]).toEqual(expect.objectContaining({ read: false, readAt: null }));
      // The 25th row kept, n-002 at 12:00:02, is where the next page starts.
      expect(page.nextCursor).toBe(
        encodeKeysetCursor({ createdAt: new Date('2026-11-27T12:00:02.000Z'), id: 'n-002' }),
      );
    });

    it('ends on a short page with a null cursor (#1597)', async () => {
      db.notification.findMany.mockResolvedValue(rows(3));

      const page = await service.list('user-1', { pageSize: 25 });

      expect(page.rows).toHaveLength(3);
      expect(page.nextCursor).toBeNull();
    });
  });

  // The count is uncapped, unlike the /unread list, and composed with the
  // actor's read ceiling as the list is (#1597).
  describe('countUnread (#1597)', () => {
    it("counts the user's own unread notifications within the actor's read ceiling", async () => {
      db.notification.count.mockResolvedValue(142);

      await expect(service.countUnread('user-1')).resolves.toBe(142);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Notification, Action.read);
      expect(db.notification.count).toHaveBeenCalledWith({ where: { userId: 'user-1', read: false, AND: [COND] } });
    });
  });

  // #649: an API key scoped to one notification marked every notification of
  // its owner's. Each write now ANDs the caller's `update` ceiling into its
  // filter, so an id outside it is skipped.
  describe('the writes', () => {
    beforeEach(() => {
      db.notification.updateMany.mockResolvedValue({ count: 1 });
    });

    // A notification already read keeps the readAt it has (#903).
    it("markRead keeps to the named unread ids of the user's own, within the caller's update ceiling", async () => {
      await service.markRead('user-1', ['n-1', 'n-2']);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.Notification,
        Action.update,
      );
      expect(db.notification.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['n-1', 'n-2'] }, userId: 'user-1', read: false, AND: [COND] },
        data: { read: true, readAt: expect.any(Date) },
      });
    });

    it("markAllRead keeps to the user's own unread notifications, within the caller's update ceiling", async () => {
      await service.markAllRead('user-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.Notification,
        Action.update,
      );
      expect(db.notification.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', read: false, AND: [COND] },
        data: { read: true, readAt: expect.any(Date) },
      });
    });
  });
});
