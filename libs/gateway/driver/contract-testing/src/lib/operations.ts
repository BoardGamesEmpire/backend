import * as proto from '@boardgamesempire/proto-gateway';

/** Every operation a DataGateway can declare, each with cases in the contract suite. */
export const OPERATIONS: readonly proto.Capability[] = [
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
  proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
  proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
  proto.Capability.CAPABILITY_FETCH_PRODUCT,
];
