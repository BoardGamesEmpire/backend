import * as proto from '@boardgamesempire/proto-gateway';

/**
 * Everything the stub knows: two games of its own invention, shaped as the
 * BoardGameGeek gateway shapes a board game, three products of its own
 * invention, and one language. Every identifier is prefixed `stub-`, so
 * nothing here can be mistaken for, or collide with, a record from a real
 * source.
 *
 * No game carries an image or a source URL: an import that followed one
 * would leave the machine, and the stub exists so that nothing does.
 *
 * Add a game or a language when a test needs one; the service serves
 * whatever is listed here.
 */

const ENGLISH: proto.LanguageData = {
  name: 'English',
  ietfTag: 'en-US',
  iso6391: 'en',
  iso6393: 'eng',
};

const TABLETOP: proto.PlatformData = {
  externalId: 'stub-tabletop',
  name: 'Tabletop',
  abbreviation: 'TT',
  platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
};

/** Every platform, category and mechanic its games carry: its lists name these (#718). */
export const STUB_PLATFORMS: proto.PlatformData[] = [TABLETOP];

export const STUB_CATEGORIES: proto.CategoryData[] = [{ externalId: 'stub-category-1', name: 'Exploration' }];

export const STUB_MECHANICS: proto.MechanicData[] = [{ externalId: 'stub-mechanic-1', name: 'Tile Placement' }];

/** One edition, the default one, as a source without edition data sends it. */
const defaultRelease = (releaseDate: string): proto.GameReleaseData => ({
  externalId: 'default',
  platform: TABLETOP,
  status: proto.ReleaseStatus.RELEASE_STATUS_RELEASED,
  releaseDate,
  localizations: [],
  languages: [ENGLISH],
});

export const STUB_BASE_GAME: proto.GameData = {
  externalId: 'stub-1001',
  title: 'Stub Island',
  contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  description: 'Settle a small island, one tile at a time.',
  yearPublished: 2020,
  designers: [{ externalId: 'stub-person-1', name: 'Ada Stub' }],
  artists: [{ externalId: 'stub-person-2', name: 'Grace Fixture' }],
  publishers: [{ externalId: 'stub-publisher-1', name: 'Stub Games' }],
  mechanics: STUB_MECHANICS,
  categories: STUB_CATEGORIES,
  families: [],
  averageRating: 7.5,
  ratingsCount: 42,
  minPlayers: 2,
  maxPlayers: 4,
  minPlaytime: 30,
  maxPlaytime: 60,
  minAge: 10,
  baseGameExternalIds: [],
  platforms: STUB_PLATFORMS,
  releases: [defaultRelease('2020-01-01')],
  themes: [],
  ageRatings: [],
  metadataKeys: [],
  metadataValues: [],
  dlc: [],
  crossReferences: [],
  worksWithExternalIds: [],
  contentExternalIds: [],
  bundleExternalIds: [],
};

export const STUB_EXPANSION: proto.GameData = {
  externalId: 'stub-1002',
  title: 'Stub Island: Harbours',
  contentType: proto.ContentType.CONTENT_TYPE_EXPANSION,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  description: 'Adds harbours, and ships to sail between them.',
  yearPublished: 2021,
  designers: [{ externalId: 'stub-person-1', name: 'Ada Stub' }],
  artists: [],
  publishers: [{ externalId: 'stub-publisher-1', name: 'Stub Games' }],
  mechanics: STUB_MECHANICS,
  categories: STUB_CATEGORIES,
  families: [],
  minPlayers: 2,
  maxPlayers: 5,
  minPlaytime: 45,
  maxPlaytime: 75,
  minAge: 10,
  baseGameExternalIds: ['stub-1001'],
  platforms: STUB_PLATFORMS,
  releases: [defaultRelease('2021-01-01')],
  themes: [],
  ageRatings: [],
  metadataKeys: [],
  metadataValues: [],
  dlc: [],
  crossReferences: [],
  worksWithExternalIds: [],
  contentExternalIds: [],
  bundleExternalIds: [],
};

/** Every game, in the order a search returns them. */
export const STUB_GAMES: readonly proto.GameData[] = [STUB_BASE_GAME, STUB_EXPANSION];

/**
 * The games of each family, by the family's external ID, for FetchFamilyGames
 * (#1450). The stub's games carry no family of their own, so importing one
 * adds no family to the game catalog.
 */
export const STUB_FAMILY_GAMES: Readonly<Record<string, readonly proto.GameData[]>> = {
  'stub-family-1': STUB_GAMES,
};

const STUB_PUBLISHER: proto.PublisherData = { externalId: 'stub-publisher-1', name: 'Stub Games' };

/** A product with no game type, so it says nothing about the game it may go with. */
const stubProduct = (
  product: Pick<proto.ProductData, 'externalId' | 'gameLinks' | 'kind' | 'title' | 'versions' | 'yearPublished'>,
): proto.ProductData => ({
  gameType: proto.GameType.GAME_TYPE_UNSPECIFIED,
  designers: [],
  artists: [],
  publishers: [STUB_PUBLISHER],
  ...product,
});

/**
 * The products, for product search, a game's products and product fetch
 * (#1572): a book the base game is played with, an accessory that supports it
 * and one that links to no game.
 */
export const STUB_PRODUCTS: readonly proto.ProductData[] = [
  {
    ...stubProduct({
      externalId: 'stub-2001',
      title: 'Stub Island Rulebook',
      kind: proto.ProductKind.PRODUCT_KIND_BOOK,
      yearPublished: 2020,
      gameLinks: [
        {
          gameExternalId: STUB_BASE_GAME.externalId,
          gameTitle: STUB_BASE_GAME.title,
          role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS,
        },
      ],
      versions: [
        {
          externalId: 'stub-2001-v1',
          title: 'Stub Island Rulebook, first printing',
          yearPublished: 2020,
          languages: [ENGLISH],
          publishers: [STUB_PUBLISHER],
        },
      ],
    }),
    gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
    platform: TABLETOP,
  },
  stubProduct({
    externalId: 'stub-2002',
    title: 'Stub Island Dice',
    kind: proto.ProductKind.PRODUCT_KIND_ACCESSORY,
    yearPublished: 2021,
    gameLinks: [
      {
        gameExternalId: STUB_BASE_GAME.externalId,
        gameTitle: STUB_BASE_GAME.title,
        role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS,
      },
    ],
    versions: [],
  }),
  stubProduct({
    externalId: 'stub-2003',
    title: 'Stub Notebook',
    kind: proto.ProductKind.PRODUCT_KIND_OTHER,
    yearPublished: 2019,
    gameLinks: [],
    versions: [],
  }),
];

export const STUB_LANGUAGES: proto.GatewayLanguageEntry[] = [
  {
    value: 'en-US',
    format: proto.LanguageCodeFormat.LANGUAGE_CODE_FORMAT_IETF_BCP_47,
    ietfTag: 'en-US',
    iso6391: 'en',
    iso6393: 'eng',
    name: 'English',
    nativeName: 'English',
  },
];
