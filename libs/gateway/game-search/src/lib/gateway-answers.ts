import { GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { DEFAULT_MAX_OFFSET, GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';

/*
 * What the game and product fan-outs check and say alike, so the two can't
 * answer the same request differently (#1574).
 */

/**
 * A failure as a log line may name it when its message may carry text the line
 * must not, such as a username (#1226) or search text (#876): the error's
 * name, its gRPC code when it has one, and a routing refusal's reason, which
 * are the server's own words.
 */
export function failureKind(err: unknown): string {
  if (!(err instanceof Error)) {
    return typeof err;
  }

  const parts = [err.name];
  if ('code' in err && (typeof err.code === 'number' || typeof err.code === 'string')) {
    parts.push(`code ${err.code}`);
  }

  if (err instanceof GatewayRoutingRefusedError) {
    parts.push(`reason ${err.reason}`);
  }

  return parts.join(', ');
}

/**
 * An UNAVAILABLE frame's message. A refusal to route says why, since it names
 * nothing about the DataGateway's own errors. Any other failure to reach it
 * stays a bare "not connected", and its detail goes to the log.
 */
export function unavailableMessage(gatewayId: string, err: unknown): string {
  return err instanceof GatewayRoutingRefusedError ? err.message : `DataGateway ${gatewayId} is not connected`;
}

/**
 * Why a request's paging can't be sent on, or undefined when it can. gRPC is
 * the coordinator's own trust boundary, and a plugin DataGateway gets whatever
 * paging it's sent, so it's checked here as well as in the API (#1450).
 */
export function pagingError(
  { limit, offset }: { limit: number; offset: number },
  maxLimit: number,
): string | undefined {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    return `limit must be a whole number from 1 to ${maxLimit}, not ${limit}`;
  }

  if (!Number.isInteger(offset) || offset < 0 || offset > DEFAULT_MAX_OFFSET) {
    return `offset must be a whole number from 0 to ${DEFAULT_MAX_OFFSET}, not ${offset}`;
  }

  return undefined;
}

/**
 * Why a search names too many DataGateways, or undefined when it doesn't. Each
 * id starts a search, and gRPC is the coordinator's own boundary, so a list
 * longer than the API allows is refused here too (#1946).
 */
export function gatewayIdsError(gatewayIds: readonly string[]): string | undefined {
  return gatewayIds.length > GAME_SEARCH_MAX_GATEWAY_IDS
    ? `gatewayIds may name at most ${GAME_SEARCH_MAX_GATEWAY_IDS} DataGateways, not ${gatewayIds.length}`
    : undefined;
}

/**
 * The DataGateways a targeted search asks: each valid id once, leaving out a
 * blank or non-string one a hand-built request leaked (#1946).
 */
export function namedGatewayIds(gatewayIds: readonly string[]): string[] {
  return [...new Set(gatewayIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}
