import type { Actor, AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { JobStatus } from '@bge/database';
import { Logger } from '@nestjs/common';
import type { ImportJobCompletedContext, ProductImportJobCompletedContext } from '../events/import.events';
import { ImportJobCompletedEvent, ProductImportJobCompletedEvent } from '../events/import.events';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { ImportActivityListener } from './import-activity.listener';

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
      thumbnail: 'http://x/y.png',
      addedToCatalog: true,
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
      ...ctx,
    },
    new Date(),
  );

const makeProductCompleted = (ctx: Partial<ProductImportJobCompletedContext> = {}) =>
  new ProductImportJobCompletedEvent(
    { id: 'job-1', status: JobStatus.Running },
    { id: 'job-1', status: JobStatus.Completed, productId: 'product-1' },
    {
      addedToCatalog: true,
      batchId: 'batch-1',
      externalId: 'thing:1',
      gatewayId: 'bgg',
      origin: ImportJobOrigin.Requested,
      productId: 'product-1',
      productTitle: 'Player Handbook',
      thumbnail: 'https://example.test/t.png',
      ...ctx,
    },
    new Date(),
  );

describe('ImportActivityListener', () => {
  let listener: ImportActivityListener;
  let db: { importActivity: { create: jest.Mock } };
  let auditContext: { getActor: jest.Mock };

  beforeEach(() => {
    db = { importActivity: { create: jest.fn().mockResolvedValue(undefined) } };
    auditContext = { getActor: jest.fn().mockReturnValue(USER_ACTOR) };
    listener = new ImportActivityListener(
      db as unknown as DatabaseService,
      auditContext as unknown as AuditContextService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('records the activity attributed to the CLS user actor', async () => {
    await listener.handle(makeCompleted());

    expect(db.importActivity.create).toHaveBeenCalledWith({
      data: {
        gameId: 'game-1',
        importedById: 'user-7',
        gatewayId: 'bgg',
        isExpansion: false,
        title: 'Catan',
        thumbnail: 'http://x/y.png',
      },
    });
  });

  it('records a null importedById for system-initiated imports', async () => {
    auditContext.getActor.mockReturnValue(SYSTEM_ACTOR);

    await listener.handle(makeCompleted());

    expect(db.importActivity.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ importedById: null }) }),
    );
  });

  it('skips a game an import announced before (#2069)', async () => {
    await listener.handle(makeCompleted({ addedToCatalog: false }));
    expect(db.importActivity.create).not.toHaveBeenCalled();
  });

  it('never throws into the emitter when the write fails', async () => {
    const failure = new Error('db down');
    const loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db.importActivity.create.mockRejectedValue(failure);

    await expect(listener.handle(makeCompleted())).resolves.toBeUndefined();

    expect(loggedError).toHaveBeenCalledWith(
      'Failed to write ImportActivity for gameId=game-1: db down',
      failure.stack,
    );
  });

  describe('a product (#2062)', () => {
    it('records one added to the game catalog, attributed to the CLS user actor', async () => {
      await listener.handleProductImported(makeProductCompleted());

      expect(db.importActivity.create).toHaveBeenCalledWith({
        data: {
          productId: 'product-1',
          importedById: 'user-7',
          gatewayId: 'bgg',
          title: 'Player Handbook',
          thumbnail: 'https://example.test/t.png',
        },
      });
    });

    it('skips one an import announced before', async () => {
      await listener.handleProductImported(makeProductCompleted({ addedToCatalog: false }));

      expect(db.importActivity.create).not.toHaveBeenCalled();
    });

    it('never throws into the emitter when the write fails', async () => {
      const failure = new Error('db down');
      const loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.importActivity.create.mockRejectedValue(failure);

      await expect(listener.handleProductImported(makeProductCompleted())).resolves.toBeUndefined();

      expect(loggedError).toHaveBeenCalledWith(
        'Failed to write ImportActivity for productId=product-1: db down',
        failure.stack,
      );
    });
  });
});
