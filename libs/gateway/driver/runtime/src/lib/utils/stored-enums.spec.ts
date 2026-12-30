import {
  ContentType,
  DataGatewayCapability,
  FamilyType,
  GameType,
  PlatformType,
  ProductGameRole,
  ProductKind,
  SearchFilterAxis,
} from '@bge/database';
import * as proto from '@boardgamesempire/proto-gateway';
import {
  toProtoContentType,
  toProtoFamilyKind,
  toProtoGameType,
  toProtoPlatformType,
  toProtoProductKind,
  toStoredCapability,
  toStoredContentType,
  toStoredFamilyType,
  toStoredGameType,
  toStoredPlatformType,
  toStoredProductGameRole,
  toStoredProductKind,
  toStoredSearchFilterAxis,
  toStoredUpstream,
} from './stored-enums';

describe('stored enums', () => {
  it('sends every stored platform type as a proto value that is stored as it again', () => {
    for (const stored of Object.values(PlatformType)) {
      expect(toStoredPlatformType(toProtoPlatformType(stored))).toBe(stored);
    }
  });

  it('stores every proto platform type but unspecified as a platform type of its own', () => {
    // UNRECOGNIZED is ts-proto's stand-in for a value it doesn't know, never sent.
    const unsent: readonly proto.PlatformType[] = [
      proto.PlatformType.PLATFORM_TYPE_UNSPECIFIED,
      proto.PlatformType.UNRECOGNIZED,
    ];
    const sent = Object.values(proto.PlatformType).filter((type) => !unsent.includes(type));

    const stored = sent.map(toStoredPlatformType);

    expect(stored).not.toContain(undefined);
    expect(new Set(stored).size).toBe(sent.length);
  });

  it('sends every stored content type but unknown as a proto value that is stored as it again', () => {
    for (const stored of Object.values(ContentType).filter((type) => type !== ContentType.Unknown)) {
      expect(toStoredContentType(toProtoContentType(stored))).toBe(stored);
    }
  });

  // The map back to proto values keeps one proto name per stored value, so
  // two names stored alike would leave filters sent as only one of them.
  it('stores every proto content type but unspecified as a content type of its own', () => {
    const unsent: readonly proto.ContentType[] = [
      proto.ContentType.CONTENT_TYPE_UNSPECIFIED,
      proto.ContentType.UNRECOGNIZED,
    ];
    const sent = Object.values(proto.ContentType).filter((type) => !unsent.includes(type));

    const stored = sent.map(toStoredContentType);

    expect(stored).not.toContain(undefined);
    expect(new Set(stored).size).toBe(sent.length);
  });

  // A DataGateway built before the accessory content type was removed still
  // sends its number, which this server reads as it does any other it doesn't
  // know (#1580).
  it('stores no content type for accessory, by the number or the name it had', () => {
    expect(toStoredContentType(5)).toBeUndefined();
    expect(toStoredContentType('CONTENT_TYPE_ACCESSORY')).toBeUndefined();
  });

  it('sends every stored game type as a proto value that is stored as it again (#1568)', () => {
    for (const stored of Object.values(GameType)) {
      expect(toStoredGameType(toProtoGameType(stored))).toBe(stored);
    }
  });

  it.each([
    ['unspecified', proto.GameType.GAME_TYPE_UNSPECIFIED],
    ['unknown to this server', 42],
    ['absent', undefined],
  ])('stores no game type for one that is %s (#1568)', (_label, sent) => {
    expect(toStoredGameType(sent)).toBeUndefined();
  });

  it('sends every stored product kind as a proto value that is stored as it again (#1574)', () => {
    for (const stored of Object.values(ProductKind)) {
      expect(toStoredProductKind(toProtoProductKind(stored))).toBe(stored);
    }
  });

  it('stores every proto product kind but unspecified as a product kind of its own (#1574)', () => {
    const unsent: readonly proto.ProductKind[] = [
      proto.ProductKind.PRODUCT_KIND_UNSPECIFIED,
      proto.ProductKind.UNRECOGNIZED,
    ];
    const sent = Object.values(proto.ProductKind).filter((kind) => !unsent.includes(kind));

    const stored = sent.map(toStoredProductKind);

    expect(sent).not.toHaveLength(0);
    expect(stored).not.toContain(undefined);
    expect(new Set(stored).size).toBe(sent.length);
  });

  it('stores every proto product game role but unspecified as a role of its own (#1574)', () => {
    const unsent: readonly proto.ProductGameRole[] = [
      proto.ProductGameRole.PRODUCT_GAME_ROLE_UNSPECIFIED,
      proto.ProductGameRole.UNRECOGNIZED,
    ];
    const sent = Object.values(proto.ProductGameRole).filter((role) => !unsent.includes(role));

    const stored = sent.map(toStoredProductGameRole);

    expect(new Set(stored)).toEqual(new Set(Object.values(ProductGameRole)));
    expect(stored).toHaveLength(Object.values(ProductGameRole).length);
  });

  it.each([
    ['unspecified', proto.ProductKind.PRODUCT_KIND_UNSPECIFIED],
    ['unknown to this server', 42],
    ['absent', undefined],
  ])('stores no product kind for one that is %s (#1574)', (_label, sent) => {
    expect(toStoredProductKind(sent)).toBeUndefined();
  });

  it.each([
    ['unspecified', proto.ProductGameRole.PRODUCT_GAME_ROLE_UNSPECIFIED],
    ['unknown to this server', 42],
    ['absent', undefined],
  ])('stores no product game role for one that is %s (#1574)', (_label, sent) => {
    expect(toStoredProductGameRole(sent)).toBeUndefined();
  });

  it('has no proto value for an unknown content type', () => {
    expect(toProtoContentType(ContentType.Unknown)).toBeUndefined();
  });

  it('stores each list capability (#718)', () => {
    expect(toStoredCapability(proto.Capability.CAPABILITY_LIST_PLATFORMS)).toBe(DataGatewayCapability.ListPlatforms);
    expect(toStoredCapability(proto.Capability.CAPABILITY_LIST_CATEGORIES)).toBe(DataGatewayCapability.ListCategories);
    expect(toStoredCapability(proto.Capability.CAPABILITY_LIST_MECHANICS)).toBe(DataGatewayCapability.ListMechanics);
  });

  it('stores the upstream account lookup (#1226)', () => {
    expect(toStoredCapability(proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT)).toBe(
      DataGatewayCapability.FindUpstreamAccount,
    );
  });

  it('stores each product capability (#1572)', () => {
    expect(toStoredCapability(proto.Capability.CAPABILITY_SEARCH_PRODUCTS)).toBe('SearchProducts');
    expect(toStoredCapability(proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME)).toBe('FetchProductsForGame');
    expect(toStoredCapability(proto.Capability.CAPABILITY_FETCH_PRODUCT)).toBe('FetchProduct');
  });

  it('stores publish year as a filterable axis (#719)', () => {
    expect(toStoredSearchFilterAxis(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR)).toBe(
      SearchFilterAxis.PublishYear,
    );
  });

  it('stores game type as a filterable axis (#1570)', () => {
    expect(toStoredSearchFilterAxis(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE)).toBe('GameType');
    expect(SearchFilterAxis.GameType).toBe('GameType');
  });

  it('stores player count and play time as filterable axes (#869)', () => {
    // Named by value: ts-jest doesn't typecheck here, so before the members
    // exist both sides of a comparison with the enum would be undefined.
    expect(toStoredSearchFilterAxis(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAYER_COUNT)).toBe('PlayerCount');
    expect(toStoredSearchFilterAxis(proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLAY_TIME)).toBe('PlayTime');
    expect(SearchFilterAxis.PlayerCount).toBe('PlayerCount');
    expect(SearchFilterAxis.PlayTime).toBe('PlayTime');
  });

  // Named by value, as above: before the stored enum exists, both sides of a
  // comparison with it would be undefined (#925).
  it.each([
    [proto.Upstream.UPSTREAM_BOARDGAMEGEEK, 'BoardGameGeek'],
    [proto.Upstream.UPSTREAM_IGDB, 'IGDB'],
    [proto.Upstream.UPSTREAM_STEAM, 'Steam'],
  ])('stores the upstream %s as %s (#925)', (sent, stored) => {
    expect(toStoredUpstream(sent)).toBe(stored);
  });

  // A newer DataGateway may name an upstream this server's proto predates;
  // gRPC hands it over as a bare number, and it's stored as none (#925).
  it.each([
    ['unspecified', proto.Upstream.UPSTREAM_UNSPECIFIED],
    ['absent', undefined],
    ['unknown to this server', 7],
  ])('stores no upstream for one that is %s', (_label, sent) => {
    expect(toStoredUpstream(sent)).toBeUndefined();
  });

  // A family is a series or a universe and nothing else, so the DataGateway's
  // kind is stored by name and every other value is no family (#1395).
  it('stores the two family kinds a DataGateway sends (#1395)', () => {
    expect(toStoredFamilyType(proto.FamilyKind.FAMILY_KIND_SERIES)).toBe(FamilyType.Series);
    expect(toStoredFamilyType(proto.FamilyKind.FAMILY_KIND_UNIVERSE)).toBe(FamilyType.Universe);
  });

  it.each([
    ['unspecified', proto.FamilyKind.FAMILY_KIND_UNSPECIFIED],
    ['unknown to this server', 99],
    ['a name the old contract sent', 'franchise'],
    ['absent', undefined],
  ])('stores no family type for a kind that is %s (#1395)', (_label, sent) => {
    expect(toStoredFamilyType(sent)).toBeUndefined();
  });

  it('sends every stored family type as a kind that is stored as it again (#1395)', () => {
    for (const stored of Object.values(FamilyType)) {
      expect(toStoredFamilyType(toProtoFamilyKind(stored))).toBe(stored);
    }
  });
});
