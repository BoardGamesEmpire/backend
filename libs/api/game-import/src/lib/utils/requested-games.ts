/** One game an import asks for, with the expansions chosen with it (#122). */
export interface RequestedGame {
  expansionExternalIds: readonly string[];
  externalId: string;
  gatewayId: string;
}

/**
 * Why the coordinator refused to start an import, as its answer carries it:
 * the user already started one of different games with this correlation id
 * (#900).
 */
export const CORRELATION_ID_REUSED = 'CORRELATION_ID_REUSED';

/**
 * The games of a request, each once and in the order first asked for. A game
 * asked for twice takes the expansions of both. External ids are a
 * DataGateway's own, so one id at two DataGateways is two games (#122).
 */
export function mergeRequestedGames(games: readonly RequestedGame[]): RequestedGame[] {
  const merged = new Map<string, RequestedGame>();

  for (const { gatewayId, externalId, expansionExternalIds } of games) {
    const key = JSON.stringify([gatewayId, externalId]);
    const chosen = [...(merged.get(key)?.expansionExternalIds ?? []), ...expansionExternalIds];
    merged.set(key, { gatewayId, externalId, expansionExternalIds: [...new Set(chosen)] });
  }

  return [...merged.values()];
}
