import { actorUserId, AuditContextService } from '@bge/actor-context';
import { DatabaseService, Prisma } from '@bge/database';
import { logFailure } from '@bge/logger';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ImportJobCompletedEvent, ProductImportJobCompletedEvent } from '../events/import.events';

@Injectable()
export class ImportActivityListener {
  private readonly logger = new Logger(ImportActivityListener.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly auditContext: AuditContextService,
  ) {}

  /**
   * Adds a game new to the game catalog, an expansion included, to import
   * activity, the public list of what was recently imported, once for each
   * game (#2069).
   */
  @OnEvent(ImportJobCompletedEvent.eventName, { async: true })
  async handle(event: ImportJobCompletedEvent): Promise<void> {
    const { gameId } = event.after;

    if (!event.addedToCatalog) {
      return this.logger.debug(
        `ImportActivityListener skipping jobId=${event.subjectId} gameId=${gameId} ` +
          `addedToCatalog=${event.addedToCatalog} isExpansion=${event.isExpansion}`,
      );
    }

    await this.record(`gameId=${gameId}`, {
      gameId,
      gatewayId: event.gatewayId,
      isExpansion: event.isExpansion,
      title: event.gameTitle,
      thumbnail: event.thumbnail,
    });
  }

  /** The same for a product new to the game catalog, or brought back to it (#2062). */
  @OnEvent(ProductImportJobCompletedEvent.eventName, { async: true })
  async handleProductImported(event: ProductImportJobCompletedEvent): Promise<void> {
    const { productId } = event;

    if (!event.addedToCatalog) {
      return this.logger.debug(
        `ImportActivityListener skipping jobId=${event.subjectId} productId=${productId} ` +
          `addedToCatalog=${event.addedToCatalog}`,
      );
    }

    await this.record(`productId=${productId}`, {
      productId,
      gatewayId: event.gatewayId,
      title: event.productTitle,
      thumbnail: event.thumbnail,
    });
  }

  /** Writes an entry. `subject` names what it is of, for the log. */
  private async record(
    subject: string,
    entry: Omit<Prisma.ImportActivityUncheckedCreateInput, 'importedById'>,
  ): Promise<void> {
    this.logger.debug(`ImportActivityListener recording activity for ${subject}`);

    // Requesting user comes from CLS (ActorAwareWorkerHost restores the
    // originating actor per job; EventEmitter2 propagates it into async
    // listeners) — null for system/external-initiated imports.
    const actor = this.auditContext.getActor();
    const importedById = actor ? actorUserId(actor) : null;

    try {
      await this.db.importActivity.create({ data: { ...entry, importedById } });
    } catch (err) {
      logFailure(this.logger, `Failed to write ImportActivity for ${subject}`, err);
    }
  }
}
