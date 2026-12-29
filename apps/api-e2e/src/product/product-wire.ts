import {
  ArtistRole,
  ContentType,
  DesignerRole,
  GameType,
  PlatformType,
  ProductGameRole,
  ProductKind,
  PublisherRole,
  Reach,
} from '@bge/database';
import { z } from 'zod';

/**
 * A product as `GET /products/:id` sends it (#1571). Strict throughout, so a
 * field that leaks onto the wire, such as who last updated it or when it was
 * deleted, fails the parse instead of passing unseen.
 */
const namedSchema = z.object({ id: z.string().min(1), name: z.string().min(1) }).strict();

const languageSchema = z
  .object({ tag: z.string().min(1), name: z.string().min(1), nativeName: z.string().nullable() })
  .strict();

const platformSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    abbreviation: z.string().nullable(),
    platformType: z.enum(PlatformType),
  })
  .strict();

const versionFacts = {
  format: z.string().nullable(),
  isbn13: z.string().nullable(),
  isbn10: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  productCode: z.string().nullable(),
};

const versionSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    subtitle: z.string().nullable(),
    thumbnail: z.string().nullable(),
    publishYear: z.number().int().nullable(),
    ...versionFacts,
    languages: z.array(languageSchema),
  })
  .strict();

const linkedGameSchema = z
  .object({
    role: z.enum(ProductGameRole),
    game: z
      .object({
        id: z.string().min(1),
        title: z.string(),
        thumbnail: z.string().nullable(),
        contentType: z.enum(ContentType),
        gameType: z.enum(GameType).nullable(),
      })
      .strict(),
  })
  .strict();

export const productWireSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    subtitle: z.string().nullable(),
    description: z.string().nullable(),
    image: z.string().nullable(),
    thumbnail: z.string().nullable(),
    publishYear: z.number().int().nullable(),
    kind: z.enum(ProductKind),
    reach: z.enum(Reach),
    parentId: z.string().nullable(),
    createdById: z.string().nullable(),
    averageRating: z.number().nullable(),
    bayesRating: z.number().nullable(),
    ratingsCount: z.number().int().nullable(),
    ...versionFacts,
    gameType: z.enum(GameType).nullable(),
    platform: platformSchema.nullable(),
    languages: z.array(languageSchema),
    publishers: z.array(
      z.object({ id: z.string().min(1), role: z.enum(PublisherRole), publisher: namedSchema }).strict(),
    ),
    designers: z.array(z.object({ id: z.string().min(1), role: z.enum(DesignerRole), designer: namedSchema }).strict()),
    artists: z.array(z.object({ id: z.string().min(1), role: z.enum(ArtistRole), artist: namedSchema }).strict()),
    games: z.array(linkedGameSchema),
    versions: z.array(versionSchema),
  })
  .strict();

export type ProductWire = z.infer<typeof productWireSchema>;

/** The body of `GET /products/:id`. */
export const productResponseWireSchema = z.object({ product: productWireSchema }).strict();

/** The body every product write answers (#1577). */
export const productWriteResponseWireSchema = z
  .object({ message: z.string().min(1), product: productWireSchema })
  .strict();
