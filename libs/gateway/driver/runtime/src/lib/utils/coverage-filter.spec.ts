import { ContentType, GameType, PlatformType } from '@bge/database';
import * as proto from '@boardgamesempire/proto-gateway';
import { toCoverageFilter } from './coverage-filter';

describe('toCoverageFilter', () => {
  it('names no axis for a search without a filter, or with empty lists', () => {
    expect(toCoverageFilter(undefined)).toEqual({});
    expect(toCoverageFilter({ platformTypes: [], contentTypes: [], gameTypes: [], excludedGameTypes: [] })).toEqual({});
  });

  it('names each axis whose list holds a value, in the server’s terms', () => {
    expect(
      toCoverageFilter({
        platformTypes: [proto.PlatformType.PLATFORM_TYPE_PORTABLE, proto.PlatformType.PLATFORM_TYPE_TABLETOP],
        contentTypes: [proto.ContentType.CONTENT_TYPE_EXPANSION],
        gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME, proto.GameType.GAME_TYPE_TRADITIONAL_CARD_GAME],
        excludedGameTypes: [proto.GameType.GAME_TYPE_TRADING_CARD_GAME],
      }),
    ).toEqual({
      platformTypes: new Set([PlatformType.Portable, PlatformType.Tabletop]),
      contentTypes: new Set([ContentType.Expansion]),
      gameTypes: new Set([GameType.BoardGame, GameType.TraditionalCardGame]),
      excludedGameTypes: new Set([GameType.TradingCardGame]),
    });
  });

  it('still names an axis whose values have no stored equivalent, so that it matches nothing', () => {
    expect(
      toCoverageFilter({
        platformTypes: [],
        contentTypes: [proto.ContentType.CONTENT_TYPE_UNSPECIFIED, 42 as unknown as proto.ContentType],
        gameTypes: [],
        excludedGameTypes: [],
      }),
    ).toEqual({ contentTypes: new Set() });
  });
});
