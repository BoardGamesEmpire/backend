import { actorUserId, AuditContextService } from '@bge/actor-context';
import { JobType, NotificationType } from '@bge/database';
import { logFailure } from '@bge/logger';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ImportJobCompletedEvent, ImportJobFailedEvent, ProductImportJobCompletedEvent } from '../events/import.events';
import { ImportEntity } from '../interfaces/import-job.interface';
import { importErrorMarker } from '../utils/sanitize-import-error';

/** The job type of each entity, which clients tell a failed import apart by. */
const JOB_TYPE = {
  [ImportEntity.Game]: JobType.GameImport,
  [ImportEntity.Product]: JobType.ProductImport,
} as const satisfies Record<ImportEntity, JobType>;

/**
 * Creates a Notification for the importing user when a game, an expansion
 * included, or a product is added to the game catalog (#1576). The first import
 * of it to complete is the one that announces it (#2069).
 *
 * The importing user is derived from the CLS actor (restored per BullMQ job
 * by ActorAwareWorkerHost and propagated through EventEmitter2), never from
 * the event payload.
 *
 * Skipped when:
 *   - nothing new was added (a re-import)
 *   - no user behind the actor (system/external-initiated import — no user to notify)
 */
@Injectable()
export class NotificationListener {
  private readonly logger = new Logger(NotificationListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly auditContext: AuditContextService,
  ) {}

  @OnEvent(ImportJobCompletedEvent.eventName, { async: true })
  async handle(event: ImportJobCompletedEvent): Promise<void> {
    const { gameId } = event.after;
    const userId = this.requestingUserId();

    if (!event.addedToCatalog || !userId) {
      return this.logger.debug(
        `NotificationListener skipping jobId=${event.subjectId} gameId=${gameId} ` +
          `addedToCatalog=${event.addedToCatalog} userId=${userId}`,
      );
    }

    this.logger.debug(
      `NotificationListener creating notification for jobId=${event.subjectId} gameId=${gameId} ` +
        `userId=${userId} isExpansion=${event.isExpansion}`,
    );

    try {
      await this.notifications.create({
        userId,
        type: event.isExpansion ? NotificationType.ExpansionImported : NotificationType.GameImported,
        payload: {
          gameId,
          gameTitle: event.gameTitle,
          thumbnail: event.thumbnail,
          jobId: event.subjectId,
          batchId: event.batchId,
        },
      });
    } catch (err) {
      logFailure(this.logger, `Failed to create Notification for userId=${userId} gameId=${gameId}`, err);
    }
  }

  /** A product new to the game catalog, or brought back to it (#1576). */
  @OnEvent(ProductImportJobCompletedEvent.eventName, { async: true })
  async handleProductImported(event: ProductImportJobCompletedEvent): Promise<void> {
    const { productId } = event;
    const userId = this.requestingUserId();

    if (!event.addedToCatalog || !userId) {
      return this.logger.debug(
        `NotificationListener skipping jobId=${event.subjectId} productId=${productId} ` +
          `addedToCatalog=${event.addedToCatalog} userId=${userId}`,
      );
    }

    try {
      await this.notifications.create({
        userId,
        type: NotificationType.ProductImported,
        payload: {
          batchId: event.batchId,
          jobId: event.subjectId,
          productId,
          productTitle: event.productTitle,
          thumbnail: event.thumbnail,
        },
      });
    } catch (err) {
      logFailure(this.logger, `Failed to create Notification for userId=${userId} productId=${productId}`, err);
    }
  }

  /**
   * Notifies the initiating user when their import fails terminally.
   * System-initiated imports (no user behind the CLS actor) produce no
   * notification.
   *
   * JobFailed fires in whichever process wins the guarded terminal
   * transition (apps/worker for import failures, apps/gateway-worker for
   * fetch failures), so this listener is registered in both modules —
   * exactly one process emits per job, so exactly one notification is
   * created.
   */
  @OnEvent(ImportJobFailedEvent.eventName, { async: true })
  async handleFailed(event: ImportJobFailedEvent): Promise<void> {
    const userId = this.requestingUserId();

    if (!userId) {
      return this.logger.debug(`NotificationListener skipping failed jobId=${event.subjectId} (system-initiated)`);
    }

    try {
      await this.notifications.create({
        userId,
        type: NotificationType.ImportFailed,
        payload: {
          // ImportFailed is shared by every import domain (games and products
          // today, profile sync etc. later). jobType is the generic discriminator clients tell
          // them apart by; the remaining fields are jobType-specific detail. What
          // the notification says is worked out when it is read (#1608).
          jobType: JOB_TYPE[event.entity],
          jobId: event.subjectId,
          batchId: event.batchId,
          gatewayId: event.gatewayId,
          externalId: event.externalId,
          origin: event.origin,
          // Sanitized code from the persisted Job.result snapshot — the raw
          // error can carry internal hostnames/IPs, gRPC transport detail or
          // Prisma text, so it stays in Job.error / operator logs and never
          // reaches the user's notification. The message is stored as a marker
          // for that code, not the snapshot's English copy: the user reads the
          // row back over HTTP, where it renders in their locale at read time.
          errorCode: event.after.result.errorCode,
          error: importErrorMarker(event.after.result.errorCode),
        },
      });
    } catch (err) {
      logFailure(
        this.logger,
        `Failed to create ImportFailed Notification for userId=${userId} jobId=${event.subjectId}`,
        err,
      );
    }
  }

  /**
   * Requesting user from the CLS actor — null when the import was initiated
   * by a system/external actor (preserving the old `userId: string | null`
   * payload semantics).
   */
  private requestingUserId(): string | null {
    const actor = this.auditContext.getActor();
    return actor ? actorUserId(actor) : null;
  }
}
