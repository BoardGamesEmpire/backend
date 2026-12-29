import type { Prisma } from '@bge/database';

/** A product's platform. */
const PLATFORM_SELECT = {
  id: true,
  name: true,
  abbreviation: true,
  platformType: true,
} as const satisfies Prisma.PlatformSelect;

/** A product's languages, in tag order. */
const LANGUAGES_SELECT = {
  select: { languageTag: { select: { tag: true, name: true, nativeName: true } } },
  orderBy: { languageTag: { tag: 'asc' } },
} as const satisfies Prisma.ProductLanguageFindManyArgs;

/**
 * The product `GET /products/:id` reads (#1571), with what is the product's
 * own. Each column is named one by one, so a new one stays off the wire until
 * someone adds it here (#460).
 *
 * The relations are the product's own facts, read once the product read has
 * passed, so no ceiling filters them. Its links to games and its versions need
 * permissions of their own, and are reads of their own.
 *
 * `parent` holds what a version reads from it: the platform and game type the
 * version leaves null. A version has its parent's reach and creator, so
 * whoever may read the version may read these.
 */
export const PRODUCT_DETAIL_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  description: true,
  image: true,
  thumbnail: true,
  publishYear: true,
  kind: true,
  reach: true,
  parentId: true,
  createdById: true,
  averageRating: true,
  bayesRating: true,
  ratingsCount: true,
  format: true,
  isbn13: true,
  isbn10: true,
  pageCount: true,
  productCode: true,
  gameType: true,
  platform: { select: PLATFORM_SELECT },
  parent: { select: { gameType: true, platform: { select: PLATFORM_SELECT } } },
  languages: LANGUAGES_SELECT,
  publishers: { select: { id: true, role: true, publisher: { select: { id: true, name: true } } } },
  designers: { select: { id: true, role: true, designer: { select: { id: true, name: true } } } },
  artists: { select: { id: true, role: true, artist: { select: { id: true, name: true } } } },
} as const satisfies Prisma.ProductSelect;

/** One version as `GET /products/:id` lists it under its product. */
export const PRODUCT_VERSION_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  thumbnail: true,
  publishYear: true,
  format: true,
  isbn13: true,
  isbn10: true,
  pageCount: true,
  productCode: true,
  languages: LANGUAGES_SELECT,
} as const satisfies Prisma.ProductSelect;

/** A product as {@link PRODUCT_DETAIL_SELECT} reads it. */
export type ProductDetailRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_DETAIL_SELECT }>;

/** A version as {@link PRODUCT_VERSION_SELECT} reads it. */
export type ProductVersionRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_VERSION_SELECT }>;
