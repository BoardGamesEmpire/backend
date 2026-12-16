import * as proto from '@boardgamesempire/proto-gateway';

/**
 * A DataGateway answered a fetch with no game, and the status says the call
 * failed (ERROR, UNAVAILABLE and the like), not that the game is missing or
 * the DataGateway throttled. It is a failed call, so it counts toward
 * auto-disable and the import fails as a DataGateway error (#970).
 */
export class GatewayFetchFailedError extends Error {
  constructor(
    readonly status: proto.ResultStatus,
    message?: string,
  ) {
    super(
      `The DataGateway answered the fetch with no game and status ${proto.ResultStatus[status] ?? status}` +
        (message ? ` — ${message}` : ''),
    );
    this.name = 'GatewayFetchFailedError';
  }
}
