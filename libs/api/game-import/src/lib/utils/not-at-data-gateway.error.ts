import { UnrecoverableError } from 'bullmq';
import type { ImportEntity } from '../interfaces/import-job.interface';

/**
 * A DataGateway answered a fetch NOT_FOUND: its upstream has no game or product
 * by the external ID, or the ID can't name one. That is a healthy answer, so it
 * counts as a success toward auto-disable, and the import fails as NOT_FOUND.
 *
 * Asking again would get the same answer and spend the upstream's budget, so
 * it is unrecoverable: BullMQ doesn't retry it, and the row fails on the first
 * answer (#928, #970). BullMQ recognises it by its class, which extends
 * `UnrecoverableError`.
 */
export class NotAtDataGatewayError extends UnrecoverableError {
  constructor(entity: ImportEntity, gatewayId: string, externalId: string, message?: string) {
    super(`DataGateway ${gatewayId} has no ${entity} for externalId=${externalId}${message ? ` — ${message}` : ''}`);
  }
}
