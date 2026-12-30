import { JobStatus, JobType } from '@bge/database';
import { ImportDispatcherService, ImportJobOrigin, productImportJobKey } from '@bge/game-import';
import { Injectable } from '@nestjs/common';
import type { RequestedBatch } from './import-batch-starter.service';
import { ImportBatchStarterService, initiatorTypeOf } from './import-batch-starter.service';

/** One product an import asks for, by its external id at a DataGateway. */
export interface RequestedProduct {
  externalId: string;
  gatewayId: string;
}

export interface StartProductImportInput {
  correlationId: string;
  products: readonly RequestedProduct[];
  searchLanguage?: string;
  userId: string | null;
}

export type ProductEnqueueResult =
  | {
      batchId: string;

      /** One per requested product, in the order requested. */
      jobs: (RequestedProduct & { jobId: string })[];

      kind: 'queued';
    }
  | {
      /** The user already started an import of something else with this correlation id (#900). */
      kind: 'correlation-id-reused';
    };

@Injectable()
export class ProductImportEnqueuerService {
  constructor(
    private readonly dispatcher: ImportDispatcherService,
    private readonly starter: ImportBatchStarterService,
  ) {}

  /**
   * Starts one import batch for the requested products (#1576): a
   * `product.import` job for each, with its `product.fetch` child. The games a
   * product is linked to are added by its import job, once they are known.
   *
   * A request is keyed and safe to send again, as a game import is
   * (ImportBatchStarterService). A product asked for twice is imported once.
   *
   * Fails for a request with no products, before anything is written, as a game
   * import does for one with no games (#122).
   */
  async enqueue(input: StartProductImportInput): Promise<ProductEnqueueResult> {
    const products = mergeRequestedProducts(input.products);

    if (products.length === 0) {
      throw new Error('An import needs at least one product, and the request names none');
    }

    const { correlationId, userId } = input;
    const started = await this.starter.start({
      correlationId,
      userId,
      label: 'product import',
      summary: `products=${products.length}`,
      systemReason: 'product-import',
      rows: (batchId) =>
        products.map(({ externalId, gatewayId }, position) => ({
          type: JobType.ProductImport,
          idempotencyKey: productImportJobKey(batchId, gatewayId, externalId),
          payload: { correlationId, gatewayId, externalId, origin: ImportJobOrigin.Requested, position },
        })),
      holds: (batch) => holdsExactly(batch, products),
      dispatch: (batch, meta) =>
        this.dispatcher.dispatchProducts(
          products.map((product) => {
            const { id, status } = jobOf(batch, product);

            return { ...product, batchId: batch.id, jobId: id, started: status !== JobStatus.Pending };
          }),
          {
            correlationId,
            initiatorType: initiatorTypeOf(userId),
            searchLanguage: input.searchLanguage,
            userId,
          },
          meta,
        ),
    });

    if (started.kind !== 'queued') {
      return started;
    }

    return {
      kind: 'queued',
      batchId: started.batch.id,
      jobs: products.map((product) => ({ ...product, jobId: jobOf(started.batch, product).id })),
    };
  }
}

/** The products of a request, each once and in the order first asked for. */
function mergeRequestedProducts(products: readonly RequestedProduct[]): RequestedProduct[] {
  const merged = new Map(
    products.map(({ externalId, gatewayId }) => [JSON.stringify([gatewayId, externalId]), { gatewayId, externalId }]),
  );

  return [...merged.values()];
}

function findJob({ id, jobs }: RequestedBatch, { externalId, gatewayId }: RequestedProduct) {
  const key = productImportJobKey(id, gatewayId, externalId);

  return jobs.find((job) => job.idempotencyKey === key);
}

function jobOf(batch: RequestedBatch, product: RequestedProduct) {
  const job = findJob(batch, product);

  if (job === undefined) {
    throw new Error(`Import batchId=${batch.id} has no job for a product it was asked for`);
  }

  return job;
}

/** Whether the batch was started for just these products, in any order. */
function holdsExactly(batch: RequestedBatch, products: readonly RequestedProduct[]): boolean {
  return batch.jobs.length === products.length && products.every((product) => findJob(batch, product) !== undefined);
}
