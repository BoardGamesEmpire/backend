import type { Actor, AuditContextService } from '@bge/actor-context';
import { JobStatus, JobType, NotificationType } from '@bge/database';
import { isI18nMessage } from '@bge/i18n';
import type { NotificationsService } from '@bge/notifications-service';
import { Logger } from '@nestjs/common';
import type { ImportJobCompletedContext } from '../events/import.events';
import { ImportJobCompletedEvent, ImportJobFailedEvent, ProductImportJobCompletedEvent } from '../events/import.events';
import { ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import { ImportErrorCode, importErrorMessage } from '../utils/sanitize-import-error';
import { NotificationListener } from './notification.listener';

const USER_ACTOR: Actor = { kind: 'user', userId: 'user-7' };
const SYSTEM_ACTOR: Actor = { kind: 'system', reason: 'scheduled-import' };

const makeCompleted = (ctx: Partial<ImportJobCompletedContext> = {}) =>
  new ImportJobCompletedEvent(
    { id: 'job-1', status: JobStatus.Running },
    { id: 'job-1', status: JobStatus.Completed, gameId: 'game-1' },
    {
      batchId: 'batch-1',
      gatewayId: 'bgg',
      externalId: 'ext-1',
      origin: ImportJobOrigin.Requested,
      gameTitle: 'Catan',
      thumbnail: null,
      gameCreated: true,
      sourceCreated: true,
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
      ...ctx,
    },
    new Date(),
  );

const makeFailed = (errorCode: ImportErrorCode = ImportErrorCode.GatewayError) =>
  new ImportJobFailedEvent(
    { id: 'job-1' }, // prior status unknown at the shared emit point — identity only
    {
      id: 'job-1',
      status: JobStatus.Failed,
      result: { errorCode, error: importErrorMessage(errorCode) },
    },
    {
      batchId: 'batch-1',
      entity: ImportEntity.Game,
      gatewayId: 'bgg',
      externalId: 'ext-1',
      origin: ImportJobOrigin.Requested,
    },
    new Date(),
  );

describe('NotificationListener', () => {
  let listener: NotificationListener;
  let notifications: { create: jest.Mock };
  let auditContext: { getActor: jest.Mock };

  beforeEach(() => {
    notifications = { create: jest.fn().mockResolvedValue(undefined) };
    auditContext = { getActor: jest.fn().mockReturnValue(USER_ACTOR) };
    listener = new NotificationListener(
      notifications as unknown as NotificationsService,
      auditContext as unknown as AuditContextService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('handle (JobCompleted)', () => {
    it('notifies the requesting user derived from the CLS actor', async () => {
      await listener.handle(makeCompleted());

      expect(notifications.create).toHaveBeenCalledWith({
        userId: 'user-7',
        type: NotificationType.GameImported,
        payload: {
          gameId: 'game-1',
          gameTitle: 'Catan',
          thumbnail: null,
          jobId: 'job-1',
          batchId: 'batch-1',
        },
      });
    });

    it('uses ExpansionImported for an add-on with a base game (#971)', async () => {
      await listener.handle(makeCompleted({ baseGameIds: ['base-1'], isExpansion: true }));

      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: NotificationType.ExpansionImported }),
      );
    });

    it('skips when the CLS actor carries no user (system-initiated import)', async () => {
      auditContext.getActor.mockReturnValue(SYSTEM_ACTOR);
      await listener.handle(makeCompleted());
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('skips when no actor is in scope at all', async () => {
      auditContext.getActor.mockReturnValue(null);
      await listener.handle(makeCompleted());
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('skips re-imports (no new source)', async () => {
      await listener.handle(makeCompleted({ sourceCreated: false }));
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('never throws into the emitter when notification creation fails', async () => {
      const failure = new Error('db down');
      const loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      notifications.create.mockRejectedValue(failure);

      await expect(listener.handle(makeCompleted())).resolves.toBeUndefined();

      expect(loggedError).toHaveBeenCalledWith(
        'Failed to create Notification for userId=user-7 gameId=game-1: db down',
        failure.stack,
      );
    });
  });

  describe('handleProductImported (#1576)', () => {
    const makeProductCompleted = (addedToCatalog = true) =>
      new ProductImportJobCompletedEvent(
        { id: 'job-1', status: JobStatus.Running },
        { id: 'job-1', status: JobStatus.Completed, productId: 'product-1' },
        {
          addedToCatalog,
          batchId: 'batch-1',
          externalId: 'thing:1',
          gatewayId: 'bgg',
          origin: ImportJobOrigin.Requested,
          productId: 'product-1',
          productTitle: 'Player Handbook',
          thumbnail: null,
        },
        new Date(),
      );

    it('notifies the requesting user that the product was added', async () => {
      await listener.handleProductImported(makeProductCompleted());

      expect(notifications.create).toHaveBeenCalledWith({
        userId: 'user-7',
        type: NotificationType.ProductImported,
        payload: {
          batchId: 'batch-1',
          jobId: 'job-1',
          productId: 'product-1',
          productTitle: 'Player Handbook',
          thumbnail: null,
        },
      });
    });

    it('notifies nobody of a re-import, or of one no user asked for', async () => {
      await listener.handleProductImported(makeProductCompleted(false));
      auditContext.getActor.mockReturnValue(SYSTEM_ACTOR);
      await listener.handleProductImported(makeProductCompleted());

      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('never throws into the emitter when notification creation fails', async () => {
      const loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      notifications.create.mockRejectedValue(new Error('db down'));

      await expect(listener.handleProductImported(makeProductCompleted())).resolves.toBeUndefined();

      expect(loggedError).toHaveBeenCalledWith(
        'Failed to create Notification for userId=user-7 productId=product-1: db down',
        expect.any(String),
      );
    });
  });

  describe('handleFailed (JobFailed)', () => {
    it('notifies the initiating user with the sanitized classification from the Job.result snapshot', async () => {
      await listener.handleFailed(makeFailed());

      expect(notifications.create).toHaveBeenCalledWith({
        userId: 'user-7',
        type: NotificationType.ImportFailed,
        payload: {
          jobType: JobType.GameImport,
          jobId: 'job-1',
          batchId: 'batch-1',
          gatewayId: 'bgg',
          externalId: 'ext-1',
          origin: 'Requested',
          errorCode: ImportErrorCode.GatewayError,
          error: expect.objectContaining({ key: 'errors.game_import.failure.gateway_error' }),
        },
      });
    });

    it("names a product job's type (#1576)", async () => {
      const failed = makeFailed();
      Object.assign(failed, { entity: ImportEntity.Product });

      await listener.handleFailed(failed);

      expect(notifications.create.mock.calls[0][0].payload.jobType).toBe(JobType.ProductImport);
    });

    it("stores a translation marker keyed on the job's own errorCode, not the English copy", async () => {
      await listener.handleFailed(makeFailed(ImportErrorCode.NotFound));

      const [{ payload }] = notifications.create.mock.calls[0];

      // The row is rendered each time the user reads it back, in the reader's
      // locale, so it must carry the key rather than text frozen at failure time.
      expect(isI18nMessage(payload.error)).toBe(true);
      expect(payload.error).toMatchObject({ key: 'errors.game_import.failure.not_found' });
      expect(payload.errorCode).toBe(ImportErrorCode.NotFound);
    });

    it('never throws into the emitter when notification creation fails, and logs it (#1426)', async () => {
      const failure = new Error('db down');
      const loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      notifications.create.mockRejectedValue(failure);

      await expect(listener.handleFailed(makeFailed())).resolves.toBeUndefined();

      expect(loggedError).toHaveBeenCalledWith(
        'Failed to create ImportFailed Notification for userId=user-7 jobId=job-1: db down',
        failure.stack,
      );
    });

    it('skips when the CLS actor carries no user (system-initiated import)', async () => {
      auditContext.getActor.mockReturnValue(SYSTEM_ACTOR);
      await listener.handleFailed(makeFailed());
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });
});
