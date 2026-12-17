import { UnrecoverableError } from 'bullmq';

/**
 * A DataGateway answered a fetch NOT_FOUND: its upstream has no game by the
 * external ID, or the ID can't name one. That is a healthy answer, so it counts
 * as a success toward auto-disable, and the import fails as NOT_FOUND.
 *
 * Asking again would get the same answer and spend the upstream's budget, so
 * it is unrecoverable: BullMQ doesn't retry it, and the row fails on the first
 * answer (#928, #970). BullMQ recognises it by its class, which extends
 * `UnrecoverableError`.
 */
export class GatewayGameNotFoundError extends UnrecoverableError {
  constructor(gatewayId: string, externalId: string, message?: string) {
    super(`DataGateway ${gatewayId} has no game for externalId=${externalId}${message ? ` — ${message}` : ''}`);
  }
}
