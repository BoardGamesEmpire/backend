import { mergeRequestedGames } from './requested-games';

const game = (gatewayId: string, externalId: string, ...expansionExternalIds: string[]) => ({
  gatewayId,
  externalId,
  expansionExternalIds,
});

describe('mergeRequestedGames (#122)', () => {
  it('joins the expansions of a game asked for twice, each once', () => {
    expect(mergeRequestedGames([game('bgg', '1', 'a', 'b'), game('bgg', '1', 'b', 'c')])).toEqual([
      game('bgg', '1', 'a', 'b', 'c'),
    ]);
  });

  it('keeps one external id at two DataGateways as two games', () => {
    const games = [game('bgg', '1'), game('igdb', '1')];

    expect(mergeRequestedGames(games)).toEqual(games);
  });

  it('keeps the order the games were first asked for in', () => {
    const merged = mergeRequestedGames([game('bgg', '3'), game('bgg', '1'), game('bgg', '3'), game('bgg', '2')]);

    expect(merged.map(({ externalId }) => externalId)).toEqual(['3', '1', '2']);
  });
});
