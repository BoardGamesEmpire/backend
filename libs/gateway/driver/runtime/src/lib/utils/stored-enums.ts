import {
  ContentFormat,
  ContentType,
  DataGatewayCapability,
  FamilyType,
  GameType,
  LanguageCodeFormat,
  PlatformType,
  ProductGameRole,
  ProductKind,
  SearchFilterAxis,
  Upstream,
} from '@bge/database';
import * as proto from '@boardgamesempire/proto-gateway';

/*
 * The proto enum values a DataGateway sends, as the server stores them. Each
 * map is keyed by the proto value's name, which is how it arrives: the
 * generated types are string enums, and the gRPC client loads enums as
 * strings. A value with no entry, such as an UNSPECIFIED one, or one the
 * server's proto doesn't know (gRPC hands those over as bare numbers), has no
 * stored equivalent, and each caller decides what that means.
 */

type ByProtoName<T> = Readonly<Record<string, T>>;

const CAPABILITIES: ByProtoName<DataGatewayCapability> = {
  [proto.Capability.CAPABILITY_SEARCH]: DataGatewayCapability.Search,
  [proto.Capability.CAPABILITY_FETCH]: DataGatewayCapability.Fetch,
  [proto.Capability.CAPABILITY_FETCH_EXPANSIONS]: DataGatewayCapability.FetchExpansions,
  [proto.Capability.CAPABILITY_LIST_LANGUAGES]: DataGatewayCapability.ListLanguages,
  [proto.Capability.CAPABILITY_LIST_PLATFORMS]: DataGatewayCapability.ListPlatforms,
  [proto.Capability.CAPABILITY_LIST_CATEGORIES]: DataGatewayCapability.ListCategories,
  [proto.Capability.CAPABILITY_LIST_MECHANICS]: DataGatewayCapability.ListMechanics,
  [proto.Capability.CAPABILITY_FETCH_GAMES]: DataGatewayCapability.FetchGames,
  [proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT]: DataGatewayCapability.FindUpstreamAccount,
  [proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES]: DataGatewayCapability.FetchFamilyGames,
  [proto.Capability.CAPABILITY_SEARCH_PRODUCTS]: DataGatewayCapability.SearchProducts,
  [proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME]: DataGatewayCapability.FetchProductsForGame,
  [proto.Capability.CAPABILITY_FETCH_PRODUCT]: DataGatewayCapability.FetchProduct,
};

const PLATFORM_TYPES: ByProtoName<PlatformType> = {
  [proto.PlatformType.PLATFORM_TYPE_CONSOLE]: PlatformType.Console,
  [proto.PlatformType.PLATFORM_TYPE_PC]: PlatformType.PC,
  [proto.PlatformType.PLATFORM_TYPE_PORTABLE]: PlatformType.Portable,
  [proto.PlatformType.PLATFORM_TYPE_MOBILE]: PlatformType.Mobile,
  [proto.PlatformType.PLATFORM_TYPE_ARCADE]: PlatformType.Arcade,
  [proto.PlatformType.PLATFORM_TYPE_TABLETOP]: PlatformType.Tabletop,
  [proto.PlatformType.PLATFORM_TYPE_OTHER]: PlatformType.Other,
  [proto.PlatformType.PLATFORM_TYPE_VIRTUAL_TABLETOP]: PlatformType.VirtualTabletop,
};

const GAME_TYPES: ByProtoName<GameType> = {
  [proto.GameType.GAME_TYPE_BOARD_GAME]: GameType.BoardGame,
  [proto.GameType.GAME_TYPE_VIDEO_GAME]: GameType.VideoGame,
  [proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME]: GameType.TabletopRolePlayingGame,
  [proto.GameType.GAME_TYPE_TRADING_CARD_GAME]: GameType.TradingCardGame,
  [proto.GameType.GAME_TYPE_TRADITIONAL_CARD_GAME]: GameType.TraditionalCardGame,
};

const CONTENT_TYPES: ByProtoName<ContentType> = {
  [proto.ContentType.CONTENT_TYPE_BASE_GAME]: ContentType.BaseGame,
  [proto.ContentType.CONTENT_TYPE_EXPANSION]: ContentType.Expansion,
  [proto.ContentType.CONTENT_TYPE_DLC]: ContentType.DLC,
  [proto.ContentType.CONTENT_TYPE_STANDALONE_EXPANSION]: ContentType.StandaloneExpansion,
  [proto.ContentType.CONTENT_TYPE_ACCESSORY]: ContentType.Accessory,
  [proto.ContentType.CONTENT_TYPE_BUNDLE]: ContentType.Bundle,
  [proto.ContentType.CONTENT_TYPE_REMAKE]: ContentType.Remake,
  [proto.ContentType.CONTENT_TYPE_REMASTER]: ContentType.Remaster,
  [proto.ContentType.CONTENT_TYPE_EXPANDED_EDITION]: ContentType.ExpandedEdition,
  [proto.ContentType.CONTENT_TYPE_PORT]: ContentType.Port,
  [proto.ContentType.CONTENT_TYPE_MOD]: ContentType.Mod,
};

const PRODUCT_KINDS: ByProtoName<ProductKind> = {
  [proto.ProductKind.PRODUCT_KIND_BOOK]: ProductKind.Book,
  [proto.ProductKind.PRODUCT_KIND_ACCESSORY]: ProductKind.Accessory,
  [proto.ProductKind.PRODUCT_KIND_SEALED]: ProductKind.Sealed,
  [proto.ProductKind.PRODUCT_KIND_CARD_PRINTING]: ProductKind.CardPrinting,
  [proto.ProductKind.PRODUCT_KIND_DECK]: ProductKind.Deck,
  [proto.ProductKind.PRODUCT_KIND_OTHER]: ProductKind.Other,
};

const PRODUCT_GAME_ROLES: ByProtoName<ProductGameRole> = {
  [proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS]: ProductGameRole.Plays,
  [proto.ProductGameRole.PRODUCT_GAME_ROLE_ADDS]: ProductGameRole.Adds,
  [proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS]: ProductGameRole.Supports,
  [proto.ProductGameRole.PRODUCT_GAME_ROLE_COMPONENT]: ProductGameRole.Component,
};

const SEARCH_FILTER_AXES: ByProtoName<SearchFilterAxis> = {
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE]: SearchFilterAxis.PlatformType,
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE]: SearchFilterAxis.ContentType,
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR]: SearchFilterAxis.PublishYear,
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT]: SearchFilterAxis.PlayerCount,
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAY_TIME]: SearchFilterAxis.PlayTime,
  [proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE]: SearchFilterAxis.GameType,
};

const LANGUAGE_CODE_FORMATS: ByProtoName<LanguageCodeFormat> = {
  [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_ISO_639_1]: LanguageCodeFormat.Iso6391,
  [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_ISO_639_3]: LanguageCodeFormat.Iso6393,
  [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47]: LanguageCodeFormat.IetfBcp47,
  [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NAME]: LanguageCodeFormat.Name,
  [proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_NATIVE_NAME]: LanguageCodeFormat.NativeName,
};

const CONTENT_FORMATS: ByProtoName<ContentFormat> = {
  [proto.ContentFormat.CONTENT_FORMAT_PLAIN_TEXT]: ContentFormat.PlainText,
  [proto.ContentFormat.CONTENT_FORMAT_HTML]: ContentFormat.Html,
  [proto.ContentFormat.CONTENT_FORMAT_BBCODE]: ContentFormat.BBCode,
  [proto.ContentFormat.CONTENT_FORMAT_MARKDOWN]: ContentFormat.Markdown,
};

// A family is a series or a universe; a DataGateway sends no other kind (#1395).
const FAMILY_TYPES: ByProtoName<FamilyType> = {
  [proto.FamilyKind.FAMILY_KIND_SERIES]: FamilyType.Series,
  [proto.FamilyKind.FAMILY_KIND_UNIVERSE]: FamilyType.Universe,
};

const UPSTREAMS: ByProtoName<Upstream> = {
  [proto.Upstream.UPSTREAM_BOARDGAMEGEEK]: Upstream.BoardGameGeek,
  [proto.Upstream.UPSTREAM_IGDB]: Upstream.IGDB,
  [proto.Upstream.UPSTREAM_STEAM]: Upstream.Steam,
};

// Own keys only, so a value that happens to name an Object.prototype member
// finds nothing.
const lookup = <T>(byName: ByProtoName<T>, value: unknown): T | undefined =>
  typeof value === 'string' && Object.hasOwn(byName, value) ? byName[value] : undefined;

export const toStoredCapability = (value: unknown): DataGatewayCapability | undefined => lookup(CAPABILITIES, value);

export const toStoredPlatformType = (value: unknown): PlatformType | undefined => lookup(PLATFORM_TYPES, value);

export const toStoredGameType = (value: unknown): GameType | undefined => lookup(GAME_TYPES, value);

export const toStoredContentType = (value: unknown): ContentType | undefined => lookup(CONTENT_TYPES, value);

export const toStoredProductKind = (value: unknown): ProductKind | undefined => lookup(PRODUCT_KINDS, value);

export const toStoredProductGameRole = (value: unknown): ProductGameRole | undefined =>
  lookup(PRODUCT_GAME_ROLES, value);

export const toStoredSearchFilterAxis = (value: unknown): SearchFilterAxis | undefined =>
  lookup(SEARCH_FILTER_AXES, value);

export const toStoredLanguageCodeFormat = (value: unknown): LanguageCodeFormat | undefined =>
  lookup(LANGUAGE_CODE_FORMATS, value);

export const toStoredContentFormat = (value: unknown): ContentFormat | undefined => lookup(CONTENT_FORMATS, value);

export const toStoredFamilyType = (value: unknown): FamilyType | undefined => lookup(FAMILY_TYPES, value);

export const toStoredUpstream = (value: unknown): Upstream | undefined => lookup(UPSTREAMS, value);

/*
 * The other way: the proto value a stored one is sent as, for a search the
 * server asks in its own terms. Each map above is one to one, so each stored
 * value has one proto name at most. ContentType.Unknown has none.
 */

const byStoredValue = <T extends string, P extends string>(byName: ByProtoName<T>): ReadonlyMap<T, P> =>
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Object.entries types every key as string; the caller names P, the proto enum these keys come from (#1321)
  new Map(Object.entries(byName).map(([name, stored]) => [stored, name as P]));

const PROTO_PLATFORM_TYPES = byStoredValue<PlatformType, proto.PlatformType>(PLATFORM_TYPES);

const PROTO_CONTENT_TYPES = byStoredValue<ContentType, proto.ContentType>(CONTENT_TYPES);

const PROTO_GAME_TYPES = byStoredValue<GameType, proto.GameType>(GAME_TYPES);

const PROTO_FAMILY_KINDS = byStoredValue<FamilyType, proto.FamilyKind>(FAMILY_TYPES);

const PROTO_PRODUCT_KINDS = byStoredValue<ProductKind, proto.ProductKind>(PRODUCT_KINDS);

export const toProtoPlatformType = (value: PlatformType): proto.PlatformType | undefined =>
  PROTO_PLATFORM_TYPES.get(value);

export const toProtoContentType = (value: ContentType): proto.ContentType | undefined => PROTO_CONTENT_TYPES.get(value);

export const toProtoGameType = (value: GameType): proto.GameType | undefined => PROTO_GAME_TYPES.get(value);

export const toProtoProductKind = (value: ProductKind): proto.ProductKind | undefined => PROTO_PRODUCT_KINDS.get(value);

// Every stored family type has a kind, so this one is never undefined.
export const toProtoFamilyKind = (value: FamilyType): proto.FamilyKind =>
  PROTO_FAMILY_KINDS.get(value) ?? proto.FamilyKind.FAMILY_KIND_UNSPECIFIED;
