/**
 * The `Job.idempotencyKey` of an import job: one per game of a DataGateway in
 * an import batch (#122). How the game came into the batch is not part of it,
 * so a game that was asked for, chosen as an expansion and needed as a base
 * game all at once still has one job, whichever of them adds it first.
 *
 * The DataGateway is part of it because each numbers its own games: one batch
 * can ask two of them for different games with the same external id. The two
 * are written as JSON because a request may put any character in either: joined
 * with a colon, `a` and `b:13` would share a key with `a:b` and `13`.
 *
 * A later batch importing the same game gets a key of its own, so that is not
 * a duplicate, while a retry within the batch is.
 */
export function importJobKey(batchId: string, gatewayId: string, externalId: string): string {
  return `${batchId}:${JSON.stringify([gatewayId, externalId])}`;
}
