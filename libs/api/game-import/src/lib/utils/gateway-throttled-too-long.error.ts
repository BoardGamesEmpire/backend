import { UnrecoverableError } from 'bullmq';

/**
 * A fetch gave up on a throttled DataGateway: the wait it asked for would end
 * past the longest throttled wait. The DataGateway is healthy, so it is not
 * reported. It is unrecoverable, so BullMQ does not retry it, and the import
 * fails as GATEWAY_THROTTLED (#928). BullMQ recognises it as unrecoverable by
 * its class, which extends `UnrecoverableError`.
 */
export class GatewayThrottledTooLongError extends UnrecoverableError {
  constructor(gatewayId: string, maxWaitHours: number) {
    super(
      `DataGateway ${gatewayId} stayed throttled past the longest throttled wait of ${maxWaitHours} ` +
        `${maxWaitHours === 1 ? 'hour' : 'hours'}; giving up on this fetch.`,
    );
  }
}
