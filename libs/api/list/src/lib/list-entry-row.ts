import type { Prisma, ProductSummary } from '@bge/database';

/** The game an entry shows, whether it names the game itself or one of its platform games. */
const ENTRY_GAME_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  image: true,
  thumbnail: true,
  contentType: true,
  gameType: true,
  publishYear: true,
} as const satisfies Prisma.GameSelect;

/**
 * What a list entry reads: its own columns and the game or platform game it
 * names, so a client can show a list without fetching each game (#1241). An
 * entry names a game, a platform game or a product, and a platform game brings
 * its overrides of image and content type (#1391), its platform and its game.
 * Each field is named, so no column ships by default (#460).
 *
 * A game is read with its entry, under no ceiling of its own, as a collection
 * row's platform game is: whoever may read the list sees what its owner put on
 * it. A product is not: only its ids are read here, and what the reader sees
 * of it is decided apart (`ListEntryService`, #1573).
 */
export const LIST_ENTRY_SELECT = {
  id: true,
  listId: true,
  gameId: true,
  platformGameId: true,
  releaseId: true,
  productId: true,
  productVersionId: true,
  position: true,
  priority: true,
  note: true,
  createdAt: true,
  updatedAt: true,
  game: { select: ENTRY_GAME_SELECT },
  platformGame: {
    select: {
      id: true,
      image: true,
      thumbnail: true,
      contentType: true,
      platform: { select: { id: true, name: true, slug: true, platformType: true } },
      game: { select: ENTRY_GAME_SELECT },
    },
  },
  release: { select: { id: true, editionName: true, releaseYear: true } },
} as const satisfies Prisma.ListEntrySelect;

export type ListEntryRow = Prisma.ListEntryGetPayload<{ select: typeof LIST_ENTRY_SELECT }>;

/** What a list entry is for: a game, on any platform or on one, or a product (#1573). */
export const ListEntryEntity = { Game: 'game', Product: 'product' } as const;

export type ListEntryEntity = (typeof ListEntryEntity)[keyof typeof ListEntryEntity];

/** The product an entry shows. A version's facts are not the product's, so none ships here. */
export type ListEntryProduct = Omit<ProductSummary, 'format' | 'parentId'>;

/** The version of the product an entry names: one printing or format of it. */
export type ListEntryProductVersion = Pick<ProductSummary, 'format' | 'id' | 'publishYear' | 'title'>;

/**
 * A list entry as the routes send it (#1573). `productId` and `product` are
 * null for a product the reader may not see, as `productVersionId` and
 * `productVersion` are, so `entity` still says the entry is for a product.
 */
export type ListEntryView = ListEntryRow & {
  readonly entity: ListEntryEntity;
  readonly product: ListEntryProduct | null;
  readonly productVersion: ListEntryProductVersion | null;
};
