import type { DatabaseService } from '@bge/database';
import { JobType, NotificationType, Prisma } from '@bge/database';
import { t } from '@bge/i18n';
import { NotificationsService } from '@bge/notifications-service';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { NotificationWire, UnreadNotificationWire } from './notification-wire';
import { notificationPage, unreadNotifications } from './notification-wire';

/**
 * A notification's user-facing text is stored as a `t()` marker and rendered
 * when the user reads it back (#188). The worker that writes the row never
 * translates; `I18nResponseInterceptor` does, on `GET /notifications/unread`
 * and on the history list `GET /notifications` (#1597), in the reader's
 * locale.
 *
 * The row is written through the real `NotificationsService`, so the marker
 * takes the same path the worker's does: a class instance into a Prisma JSON
 * column, and back out as a plain object the interceptor must still recognize.
 *
 * Each row also comes back with what it says and opens, `message` and
 * `target`, worked out from its type and payload when it is read (#1608), so
 * the cases below read every row from both lists.
 */
describe('notification read-back', () => {
  const baseUrl = requireBaseUrl(process.env);
  const UNREAD_PATH = '/api/notifications/unread';
  const LIST_PATH = '/api/notifications';

  let db: TestDatabase;
  let actors: Actors;
  let notifications: NotificationsService;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    notifications = new NotificationsService(db.client as unknown as DatabaseService);
  });

  afterAll(async () => {
    await db.close();
  });

  /** The reader's notifications as each list returns them. */
  async function readBoth(reader: Caller): Promise<{
    listed: readonly NotificationWire[];
    unread: readonly UnreadNotificationWire[];
  }> {
    const unreadResponse = await request(baseUrl).get(UNREAD_PATH).set(reader.headers).expect(200);
    const listResponse = await request(baseUrl).get(LIST_PATH).set(reader.headers).expect(200);

    return {
      unread: unreadNotifications(unreadResponse, `GET ${UNREAD_PATH}`),
      listed: notificationPage(listResponse, `GET ${LIST_PATH}`).notifications,
    };
  }

  const inviteReceived = (userId: string, eventTitle: string) => ({
    userId,
    type: NotificationType.EventInviteReceived,
    payload: { eventId: 'event-1', eventTitle, inviteId: 'invite-1', inviterName: 'Ann' },
  });

  const importFailed = (userId: string) => ({
    userId,
    type: NotificationType.ImportFailed,
    payload: {
      jobType: JobType.GameImport,
      jobId: 'job-1',
      batchId: 'batch-1',
      gatewayId: 'bgg',
      externalId: 'ext-1',
      origin: 'Requested',
      errorCode: 'GATEWAY_ERROR',
      error: t('errors.game_import.failure.gateway_error'),
    },
  });

  it('renders an ImportFailed message stored as a marker to its text, and keeps the code', async () => {
    const reader = await actors.user();
    await notifications.create(importFailed(reader.user.id));

    const response = await request(baseUrl).get(UNREAD_PATH).set(reader.headers).expect(200);
    const unread = unreadNotifications(response, `GET ${UNREAD_PATH}`);

    expect(unread).toHaveLength(1);
    const [notification] = unread;
    expect(notification.type).toBe(NotificationType.ImportFailed);
    expect(notification.payload?.['errorCode']).toBe('GATEWAY_ERROR');
    expect(notification.payload?.['error']).toBe('Fetching game data from the gateway failed.');

    // The history list renders the same marker the same way (#1597).
    const listResponse = await request(baseUrl).get(LIST_PATH).set(reader.headers).expect(200);
    const { notifications: listed } = notificationPage(listResponse, `GET ${LIST_PATH}`);

    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(notification.id);
    expect(listed[0].payload?.['errorCode']).toBe('GATEWAY_ERROR');
    expect(listed[0].payload?.['error']).toBe('Fetching game data from the gateway failed.');
  });

  it('says who invited the reader to what, and opens the invite (#1608)', async () => {
    const reader = await actors.user();
    await notifications.create(inviteReceived(reader.user.id, 'Game night'));

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].message).toEqual({ title: 'Ann invited you to Game night' });
      expect(rows[0].target).toEqual({ kind: 'receivedInvite', inviteId: 'invite-1', eventId: 'event-1' });
    }
  });

  it('puts text a user wrote into a title as written, and renders none of it (#1603)', async () => {
    const reader = await actors.user();
    await notifications.create(inviteReceived(reader.user.id, '$t(errors.game.not_found) {x}'));

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].message.title).toBe('Ann invited you to $t(errors.game.not_found) {x}');
    }
  });

  it('gives an ImportFailed notification the rendered error as its body, and opens its batch (#1608)', async () => {
    const reader = await actors.user();
    await notifications.create(importFailed(reader.user.id));

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].payload?.['error']).toBe('Fetching game data from the gateway failed.');
      expect(rows[0].message).toEqual({
        title: 'An import failed',
        body: 'Fetching game data from the gateway failed.',
      });
      expect(rows[0].target).toEqual({ kind: 'importBatch', batchId: 'batch-1' });
    }
  });

  it('names a nominated game with its subtitle, and opens the nomination on its event (#1306)', async () => {
    const reader = await actors.user();

    await notifications.create({
      userId: reader.user.id,
      type: NotificationType.GameNominated,
      payload: {
        eventId: 'event-1',
        eventTitle: 'Game night',
        nominatedGameSubtitle: 'Seafarers',
        nominatedGameTitle: 'Catan',
        nominationId: 'nomination-1',
      },
    });

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].message).toEqual({ title: 'Catan: Seafarers was nominated for Game night' });
      expect(rows[0].target).toEqual({ kind: 'event', eventId: 'event-1', nominationId: 'nomination-1' });
    }
  });

  it('leaves the target out of a notification with nothing to open (#1608)', async () => {
    const reader = await actors.user();

    await notifications.create({
      userId: reader.user.id,
      type: NotificationType.EventDeleted,
      payload: { eventId: 'event-1', eventTitle: 'Game night' },
    });

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].message).toEqual({ title: 'Game night was deleted' });
      expect(rows[0]).not.toHaveProperty('target');
    }
  });

  it('lists a notification with a JSON null payload under the generic title, and the rows around it (#1608)', async () => {
    const reader = await actors.user();
    await notifications.create(inviteReceived(reader.user.id, 'Game night'));
    // A row this version doesn't write, such as one another version left: the column holds a JSON null.
    await db.client.notification.create({
      data: { userId: reader.user.id, type: NotificationType.EventDeleted, payload: Prisma.JsonNull },
    });
    await notifications.create({
      userId: reader.user.id,
      type: NotificationType.EventDeleted,
      payload: { eventId: 'event-2', eventTitle: 'Movie night' },
    });

    const { listed, unread } = await readBoth(reader);

    for (const rows of [unread, listed]) {
      expect(rows.map((row) => row.message.title).sort()).toEqual([
        'Ann invited you to Game night',
        'Movie night was deleted',
        'You have a new notification',
      ]);
      expect(rows.find((row) => row.payload === null)).not.toHaveProperty('target');
    }
  });
});
