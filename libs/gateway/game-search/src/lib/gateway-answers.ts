import { GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { DEFAULT_MAX_OFFSET, GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';
import { ResultStatus } from '@boardgamesempire/proto-gateway';
import type { MonoTypeOperatorFunction } from 'rxjs';
import { concat, defer, EMPTY, of } from 'rxjs';
import { tap } from 'rxjs/operators';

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

/** An UNAVAILABLE frame's message for a DataGateway whose stream just stopped. */
export function unfinishedMessage(gatewayId: string): string {
  return `DataGateway ${gatewayId} ended its answer without finishing it`;
}

/**
 * Ends a DataGateway's list with `unfinished()` when its stream completes with
 * no final frame, which is any but a RESULT (#1574). The contract has every
 * list end in one, but a plugin DataGateway can break it, and a client can't
 * tell a list that just stops from a whole one, or, in a search naming no
 * DataGateway, know that one was asked.
 */
export function withFinalFrame<T extends { status: ResultStatus }>(unfinished: () => T): MonoTypeOperatorFunction<T> {
  return (frames$) =>
    defer(() => {
      let final = false;

      return concat(
        frames$.pipe(
          tap(({ status }) => {
            final ||= status !== ResultStatus.RESULT_STATUS_RESULT;
          }),
        ),
        defer(() => (final ? EMPTY : of(unfinished()))),
      );
    });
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
