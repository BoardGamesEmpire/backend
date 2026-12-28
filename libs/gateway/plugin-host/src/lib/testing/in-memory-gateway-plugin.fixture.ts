import type { DataGatewayDriverFactory } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import type { PluginFactory } from '@boardgamesempire/plugin-contract';
import * as proto from '@boardgamesempire/proto-gateway';

/**
 * A data-gateway plugin for the specs that run one in a separate process
 * (#197): the contract's in-memory driver over one game, serving every
 * operation the driver contract has. `separate-process-plugin.fixture.ts`
 * bundles this file into a plugin artifact directory; a spec imports the
 * constants below for the contract's run.
 */

const { CONTENT_TYPE_BASE_GAME: BASE_GAME, CONTENT_TYPE_EXPANSION: EXPANSION } = proto.ContentType;

const {
  SEARCH_FILTER_AXIS_PLATFORM_TYPE: PLATFORM_TYPE_AXIS,
  SEARCH_FILTER_AXIS_CONTENT_TYPE: CONTENT_TYPE_AXIS,
  SEARCH_FILTER_AXIS_PUBLISH_YEAR: PUBLISH_YEAR_AXIS,
  SEARCH_FILTER_AXIS_PLAYER_COUNT: PLAYER_COUNT_AXIS,
  SEARCH_FILTER_AXIS_PLAY_TIME: PLAY_TIME_AXIS,
} = proto.SearchFilterAxis;

/** Every operation the driver serves, as the contract's run names them. */
export const IN_MEMORY_GATEWAY_CAPABILITIES: readonly proto.Capability[] = [
  proto.Capability.CAPABILITY_SEARCH,
  proto.Capability.CAPABILITY_FETCH,
  proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
  proto.Capability.CAPABILITY_LIST_LANGUAGES,
  proto.Capability.CAPABILITY_LIST_PLATFORMS,
  proto.Capability.CAPABILITY_LIST_CATEGORIES,
  proto.Capability.CAPABILITY_LIST_MECHANICS,
  proto.Capability.CAPABILITY_FETCH_GAMES,
  proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
  proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
];

export const IN_MEMORY_GATEWAY_FILTERABLE_AXES: readonly proto.SearchFilterAxis[] = [
  PLATFORM_TYPE_AXIS,
  CONTENT_TYPE_AXIS,
  PUBLISH_YEAR_AXIS,
  PLAYER_COUNT_AXIS,
  PLAY_TIME_AXIS,
];

/** The one game and family the driver holds, and the upstream account it finds. */
export const IN_MEMORY_GATEWAY_KNOWN = {
  externalId: 'bgg-13',
  familyExternalId: 'family-1',
  searchQuery: 'catan',
  username: 'Ada',
} as const;

const game: proto.GameData = {
  externalId: IN_MEMORY_GATEWAY_KNOWN.externalId,
  title: 'Catan',
  contentType: BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  designers: [],
  artists: [],
  publishers: [],
  mechanics: [],
  categories: [],
  families: [],
  baseGameExternalIds: [],
  platforms: [],
  releases: [],
  themes: [],
  ageRatings: [],
  metadataKeys: [],
  metadataValues: [],
  dlc: [],
  crossReferences: [{ upstream: proto.Upstream.UPSTREAM_STEAM, id: '544730' }],
  worksWithExternalIds: [],
  contentExternalIds: [],
  bundleExternalIds: [],
};

const searchHit: proto.GameSearchData = {
  externalId: IN_MEMORY_GATEWAY_KNOWN.externalId,
  title: 'Catan',
  contentType: BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  baseGameExternalIds: [],
  availablePlatforms: [],
  availableReleases: [],
  crossReferences: [{ upstream: proto.Upstream.UPSTREAM_STEAM, id: '544730' }],
};

const plugin: PluginFactory = () => {
  // A new driver on every call, as the driver factory contract asks (#1083).
  const driverFactory: DataGatewayDriverFactory = () =>
    new InMemoryGatewayDriver({
      games: [game],
      searchResults: [searchHit],
      expansionsByBaseExternalId: { [IN_MEMORY_GATEWAY_KNOWN.externalId]: [searchHit] },
      families: { [IN_MEMORY_GATEWAY_KNOWN.familyExternalId]: [searchHit] },
      languages: [{ value: 'en-US', format: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47 }],
      platforms: [
        { externalId: 'tabletop', name: 'Tabletop', platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP },
      ],
      categories: [{ externalId: '1009', name: 'Abstract Strategy' }],
      mechanics: [{ externalId: '2082', name: 'Worker Placement' }],
      coverage: {
        platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
        contentTypes: [BASE_GAME, EXPANSION],
        gameTypes: [proto.GameType.GAME_TYPE_BOARD_GAME],
      },
      filterableAxes: [...IN_MEMORY_GATEWAY_FILTERABLE_AXES],
      upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
      upstreamAccountsByUsername: {
        [IN_MEMORY_GATEWAY_KNOWN.username]: {
          externalId: '4217',
          displayName: IN_MEMORY_GATEWAY_KNOWN.username,
          profileUrl: 'https://boardgamegeek.com/user/Ada',
        },
      },
    });

  return driverFactory;
};

export default plugin;
