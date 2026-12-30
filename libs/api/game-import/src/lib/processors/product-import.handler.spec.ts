import type { DatabaseService } from '@bge/database';
import { ContentFormat, InitiatorType, JobStatus, ProductGameRole, ResourceType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { WebhookEventType } from '@bge/webhooks';
import * as proto from '@boardgamesempire/proto-gateway';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job } from 'bullmq';
import { JobNames } from '../constants/queue.constants';
import { ProductImportJobCompletedEvent } from '../events/import.events';
import type { ProductImportJobPayload } from '../interfaces/import-job.interface';
import { ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import type { ImportBatchCompletionService } from '../services/batch-completion.service';
import type { ExpansionSpawnerService } from '../services/expansion-spawner.service';
import type { ProductGameLinkService } from '../services/product-game-link.service';
import type { ProductUpsertService } from '../services/product-upsert.service';
import { ImportJobGoneError } from '../utils/import-job-gone.error';
import { ProductImportHandler } from './product-import.handler';

describe('ProductImportHandler (#1576)', () => {
  let handler: ProductImportHandler;
  let db: {
    $transaction: jest.Mock;
    dataGateway: { findUnique: jest.Mock };
    job: { findUnique: jest.Mock; updateMany: jest.Mock };
    productSource: { updateMany: jest.Mock };
  };
  let upsert: jest.Mock;
  let linkProduct: jest.Mock;
  let spawnLinkedGames: jest.Mock;
  let emit: jest.Mock;
  let checkAndEmit: jest.Mock;

  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
  const payload: ProductImportJobPayload = {
    jobId: 'job-1',
    batchId: 'batch-1',
    correlationId: 'corr-1',
    gatewayId: 'bgg',
    externalId: 'thing:1',
    searchLanguage: 'en',
    background: true,
    initiatorType: InitiatorType.User,
    userId: 'user-7',
    origin: ImportJobOrigin.Requested,
  };

  const fetched = {
    externalId: 'thing:1',
    title: 'Player Handbook',
    thumbnailUrl: 'https://example.test/t.png',
    gameLinks: [{ gameExternalId: 'family:1', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS }],
  } as proto.ProductData;

  const makeJob = (data: object = payload): Job<ProductImportJobPayload> =>
    ({
      name: JobNames.ProductImport,
      id: '1',
      data: wrapJobData(data, meta),
      getChildrenValues: jest.fn().mockResolvedValue({ '{bge.games}.fetch:job-1': fetched }),
    }) as unknown as Job<ProductImportJobPayload>;

  const completion = () => db.job.updateMany.mock.calls[1][0];

  beforeEach(() => {
    db = {
      $transaction: jest.fn((work: (tx: unknown) => Promise<unknown>) => work(db)),
      job: {
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      productSource: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      dataGateway: { findUnique: jest.fn().mockResolvedValue({ contentFormat: ContentFormat.Html }) },
    };
    upsert = jest
      .fn()
      .mockResolvedValue({ productId: 'product-1', created: true, restored: false, skippedVersionIds: [] });
    linkProduct = jest.fn().mockResolvedValue({ gamesToAdd: ['family:1'] });
    spawnLinkedGames = jest.fn().mockResolvedValue(undefined);
    emit = jest.fn();
    checkAndEmit = jest.fn().mockResolvedValue(undefined);

    handler = new ProductImportHandler(
      db as unknown as DatabaseService,
      { emit } as unknown as EventEmitter2,
      { checkAndEmit } as unknown as ImportBatchCompletionService,
      { upsert } as unknown as ProductUpsertService,
      { linkProduct } as unknown as ProductGameLinkService,
      { spawnLinkedGames } as unknown as ExpansionSpawnerService,
    );
  });

  it('stores the product, links it and completes the job with it', async () => {
    await handler.run(makeJob());

    expect(upsert).toHaveBeenCalledWith(fetched, 'bgg', ContentFormat.Html);
    expect(linkProduct).toHaveBeenCalledWith({
      gatewayId: 'bgg',
      productId: 'product-1',
      links: [{ externalId: 'family:1', role: ProductGameRole.Plays }],
    });
    expect(spawnLinkedGames).toHaveBeenCalledWith(
      {
        background: true,
        batchId: 'batch-1',
        correlationId: 'corr-1',
        externalIds: ['family:1'],
        gatewayId: 'bgg',
        initiatorType: InitiatorType.User,
        parentJobId: 'job-1',
        searchLanguage: 'en',
        userId: 'user-7',
      },
      meta,
    );
    expect(completion()).toEqual({
      where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
      data: {
        status: JobStatus.Completed,
        completedAt: expect.any(Date),
        productId: 'product-1',
        result: {
          productId: 'product-1',
          productTitle: 'Player Handbook',
          thumbnail: 'https://example.test/t.png',
        },
      },
    });
    expect(checkAndEmit).toHaveBeenCalledWith('batch-1');
  });

  // Games are added first, so the batch can't finish while a job of it is missing.
  it('adds games before completing, and checks the batch last', async () => {
    await handler.run(makeJob());

    const completed = db.job.updateMany.mock.invocationCallOrder[1];
    expect(spawnLinkedGames.mock.invocationCallOrder[0]).toBeLessThan(completed);
    expect(completed).toBeLessThan(checkAndEmit.mock.invocationCallOrder[0]);
  });

  it('adds no job when there is no game to add', async () => {
    linkProduct.mockResolvedValue({ gamesToAdd: [] });

    await handler.run(makeJob());

    expect(spawnLinkedGames).not.toHaveBeenCalled();
  });

  // Asked of the stored product, not of this run: a run that stored it and then
  // failed told nobody, and the next one finds it already there.
  it.each([
    ['one not announced yet', 1, true],
    ['one announced before', 0, false],
  ])('says %s was added to the catalog when %i is claimed: %s', async (_case, count, addedToCatalog) => {
    upsert.mockResolvedValue({ productId: 'product-1', created: false, restored: false, skippedVersionIds: [] });
    db.productSource.updateMany.mockResolvedValue({ count });

    await handler.run(makeJob());

    expect(db.productSource.updateMany).toHaveBeenCalledWith({
      where: { gatewayId: 'bgg', externalId: 'thing:1', announcedAt: null },
      data: { announcedAt: expect.any(Date) },
    });

    const [name, event] = emit.mock.calls.find(([each]) => each === ProductImportJobCompletedEvent.eventName) ?? [];
    expect(name).toBeDefined();
    expect(event).toMatchObject({
      entity: ImportEntity.Product,
      subject: ResourceType.Job,
      subjectId: 'job-1',
      batchId: 'batch-1',
      gatewayId: 'bgg',
      externalId: 'thing:1',
      origin: ImportJobOrigin.Requested,
      productId: 'product-1',
      productTitle: 'Player Handbook',
      thumbnail: 'https://example.test/t.png',
      addedToCatalog,
      after: { id: 'job-1', status: JobStatus.Completed, productId: 'product-1' },
    });
  });

  const webhook = () => emit.mock.calls.filter(([name]) => name === WebhookEventType.ProductImported);

  it('sends the product.imported webhook for a product new to the game catalog, or brought back', async () => {
    await handler.run(makeJob());

    expect(webhook()).toEqual([
      [
        WebhookEventType.ProductImported,
        {
          data: {
            jobId: 'job-1',
            batchId: 'batch-1',
            productId: 'product-1',
            productTitle: 'Player Handbook',
            thumbnail: 'https://example.test/t.png',
            origin: ImportJobOrigin.Requested,
            gatewayId: 'bgg',
            externalId: 'thing:1',
          },
          householdId: null,
          occurrenceId: 'job-1',
          subjectId: 'product-1',
        },
      ],
    ]);
  });

  it('sends no webhook for a product announced before', async () => {
    db.productSource.updateMany.mockResolvedValue({ count: 0 });

    await handler.run(makeJob());

    expect(webhook()).toEqual([]);
  });

  it('fails for a job whose row is gone, storing nothing', async () => {
    db.job.updateMany.mockResolvedValue({ count: 0 });
    db.job.findUnique.mockResolvedValue(null);

    await expect(handler.run(makeJob())).rejects.toBeInstanceOf(ImportJobGoneError);

    expect(upsert).not.toHaveBeenCalled();
  });

  // Run again after it completed, as a redelivered job is.
  it('announces nothing for a row that is already terminal', async () => {
    db.job.updateMany.mockResolvedValue({ count: 0 });

    await handler.run(makeJob());

    expect(emit).not.toHaveBeenCalled();
    expect(db.productSource.updateMany).not.toHaveBeenCalled();
    expect(checkAndEmit).not.toHaveBeenCalled();
  });
});
