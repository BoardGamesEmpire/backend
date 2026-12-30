import { DatabaseService, JobStatus, Prisma } from '@bge/database';
import { extractJobMeta } from '@bge/queue-actor-context';
import { webhookEnvelope, WebhookEventType } from '@bge/webhooks';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Job } from 'bullmq';
import { PRODUCT_TRANSACTION_TIMEOUT_MS } from '../constants/product-transaction.constants';
import { ProductImportJobCompletedEvent } from '../events/import.events';
import type { PersistedProductJobResult, ProductImportJobPayload } from '../interfaces/import-job.interface';
import { ImportBatchCompletionService } from '../services/batch-completion.service';
import { ExpansionSpawnerService } from '../services/expansion-spawner.service';
import { ProductGameLinkService } from '../services/product-game-link.service';
import { importedGameLinks, ProductUpsertService } from '../services/product-upsert.service';
import { extractProductDataFromChildren } from '../utils/extract-game-data';
import { contentFormatOf, markImportRunning } from '../utils/import-job-row';

/**
 * Persists a product of an import batch, in apps/worker, from the ProductData
 * its fetch child returned (#1576). GameImportProcessor hands it each
 * `product.import` job, and its `failed` handler serves both kinds.
 *
 * The product is stored and linked to the games the game catalog holds, and the
 * games it needs are added to the batch before its job is Completed, so the
 * batch can't finish early. A redelivered job stores the same again and adds no
 * second job, and it announces the product only if no run has.
 */
@Injectable()
export class ProductImportHandler {
  private readonly logger = new Logger(ProductImportHandler.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly events: EventEmitter2,
    private readonly batchCompletion: ImportBatchCompletionService,
    private readonly productUpsert: ProductUpsertService,
    private readonly productGameLinks: ProductGameLinkService,
    private readonly expansionSpawner: ExpansionSpawnerService,
  ) {}

  async run(job: Job<ProductImportJobPayload>): Promise<PersistedProductJobResult> {
    const initiatedAt = new Date();
    const { jobId, batchId, gatewayId, origin } = job.data;
    const fetched = extractProductDataFromChildren(await job.getChildrenValues());

    this.logger.log(`${origin} product import: jobId=${jobId} externalId=${fetched.externalId}`);

    await markImportRunning(this.db, jobId, job.id!.toString());

    const { productId } = await this.productUpsert.upsert(
      fetched,
      gatewayId,
      await contentFormatOf(this.db, gatewayId),
    );
    const { gamesToAdd } = await this.productGameLinks.linkProduct({
      gatewayId,
      productId,
      links: importedGameLinks(fetched.gameLinks),
    });

    if (gamesToAdd.length > 0) {
      await this.addGames(job, gamesToAdd);
    }

    const result: PersistedProductJobResult = {
      productId,
      productTitle: fetched.title,
      thumbnail: fetched.thumbnailUrl ?? null,
    };
    const { completed, addedToCatalog } = await this.complete(jobId, result, {
      gatewayId,
      externalId: fetched.externalId,
    });

    if (!completed) {
      this.logger.warn(`Import for jobId=${jobId} hit an already-terminal row; skipping completion events`);

      return result;
    }

    this.emitCompleted(
      new ProductImportJobCompletedEvent(
        { id: jobId, status: JobStatus.Running },
        { id: jobId, status: JobStatus.Completed, productId },
        {
          ...result,
          batchId,
          gatewayId,
          externalId: fetched.externalId,
          origin,
          addedToCatalog,
        },
        initiatedAt,
      ),
    );

    await this.batchCompletion.checkAndEmit(batchId);

    return result;
  }

  /**
   * Marks the job Completed, unless its row is already terminal, and says
   * whether the product is new to the game catalog, or back in it, with nobody
   * told yet. The product's DataGateway link holds that, not this run: a run
   * that stored the product and then failed told nobody, and a later one finds
   * the product already there. One import claims it, and only by completing.
   */
  private complete(
    jobId: string,
    result: PersistedProductJobResult,
    source: { externalId: string; gatewayId: string },
  ): Promise<{ addedToCatalog: boolean; completed: boolean }> {
    return this.db.$transaction(
      async (tx) => {
        const { count } = await tx.job.updateMany({
          where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
          data: {
            status: JobStatus.Completed,
            completedAt: new Date(),
            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue needs an index signature, which an interface lacks, so the types aren't comparable and the cast goes through unknown (#1321)
            result: result as unknown as Prisma.InputJsonValue,
            productId: result.productId,
          },
        });
        if (count === 0) {
          return { addedToCatalog: false, completed: false };
        }

        const announced = await tx.productSource.updateMany({
          where: { ...source, announcedAt: null },
          data: { announcedAt: new Date() },
        });

        return { addedToCatalog: announced.count > 0, completed: true };
      },
      { timeout: PRODUCT_TRANSACTION_TIMEOUT_MS },
    );
  }

  /**
   * Emits the in-process completion event and, for a product new to the game
   * catalog or brought back to it, the `product.product.imported.v1` webhook,
   * as a game's import does for a new source. The occurrence is the job, so a
   * repeated emit is delivered once.
   */
  private emitCompleted(event: ProductImportJobCompletedEvent): void {
    this.events.emit(ProductImportJobCompletedEvent.eventName, event);

    if (!event.addedToCatalog) {
      return;
    }

    this.events.emit(
      WebhookEventType.ProductImported,
      webhookEnvelope({
        subjectId: event.productId,
        occurrenceId: event.subjectId,
        data: {
          jobId: event.subjectId,
          batchId: event.batchId,
          productId: event.productId,
          productTitle: event.productTitle,
          thumbnail: event.thumbnail,
          origin: event.origin,
          gatewayId: event.gatewayId,
          externalId: event.externalId,
        },
      }),
    );
  }

  /** Adds the games to the batch, under the product's job and attributed to the same actor. */
  private async addGames(job: Job<ProductImportJobPayload>, externalIds: readonly string[]): Promise<void> {
    const data = job.data;
    const meta = extractJobMeta(data);
    if (!meta) {
      // Unreachable in practice: ActorAwareWorkerHost rejects a job without the envelope.
      throw new Error(`Cannot add games for job ${job.id}: missing actor meta envelope`);
    }

    await this.expansionSpawner.spawnLinkedGames(
      {
        background: data.background,
        batchId: data.batchId,
        correlationId: data.correlationId,
        externalIds,
        gatewayId: data.gatewayId,
        initiatorType: data.initiatorType,
        parentJobId: data.jobId,
        searchLanguage: data.searchLanguage,
        userId: data.userId,
      },
      meta,
    );
  }
}
