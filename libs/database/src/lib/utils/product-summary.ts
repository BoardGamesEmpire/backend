import type { Prisma } from '../client';

/**
 * A live product that can be shown: not deleted, and for a version not the
 * version of a deleted product, whose facts it would show (#1571).
 */
export const SHOWABLE_PRODUCT = {
  deletedAt: null,
  OR: [{ parentId: null }, { parent: { is: { deletedAt: null } } }],
} as const satisfies Prisma.ProductWhereInput;

/**
 * What a row that names a product, or one version of it, shows of it (#1573):
 * a collection entry, a copy and a list entry all read this. A version's kind
 * is its parent's, and its platform and game type are null on its own row.
 */
export const PRODUCT_SUMMARY_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  image: true,
  thumbnail: true,
  publishYear: true,
  kind: true,
  gameType: true,
  format: true,
  parentId: true,
  platform: { select: { id: true, name: true, slug: true, platformType: true } },
} as const satisfies Prisma.ProductSelect;

export type ProductSummary = Prisma.ProductGetPayload<{ select: typeof PRODUCT_SUMMARY_SELECT }>;

/** A product or version a row names, and whether the reader owns that row (#1573). */
export interface ProductReference {
  readonly ownRow: boolean;
  readonly productId: string;
}

/**
 * What the reader sees of each product `references` names: its summary, or
 * null when it is hidden from them (#1573).
 *
 * - **A row the reader owns** shows its product whatever has happened to it:
 *   made private since, deleted, its creator's account gone. What someone owns
 *   is their own record, and it must not go blank under them.
 * - **Anyone else's row** shows a product only while it can be shown and
 *   `readable`, the caller's composed Product read rule, lets the reader see
 *   it. A deleted one is hidden from staff too.
 *
 * One product may be named both ways, by the reader's own row and by a
 * friend's on the same page, so each reference is answered by its own rule.
 *
 * Both reads are top-level reads of `product`, never a relation of the rows
 * that name it: a deny-all in an `include` is dropped, and would show every
 * product (`docs/agents/gotchas.md`). This helper holds no permission logic.
 */
export async function readShownProducts(
  db: Pick<Prisma.TransactionClient, 'product'>,
  references: readonly ProductReference[],
  readable: Prisma.ProductWhereInput,
): Promise<(reference: ProductReference) => ProductSummary | null> {
  const own = await readSummaries(db, idsOf(references, true), (id) => ({ id }));
  const others = await readSummaries(db, idsOf(references, false), (id) => ({
    AND: [{ id }, SHOWABLE_PRODUCT, readable],
  }));

  return ({ ownRow, productId }) => (ownRow ? own : others).get(productId) ?? null;
}

function idsOf(references: readonly ProductReference[], ownRow: boolean): string[] {
  return [
    ...new Set(references.filter((reference) => reference.ownRow === ownRow).map((reference) => reference.productId)),
  ];
}

async function readSummaries(
  db: Pick<Prisma.TransactionClient, 'product'>,
  ids: string[],
  where: (id: { in: string[] }) => Prisma.ProductWhereInput,
): Promise<ReadonlyMap<string, ProductSummary>> {
  if (ids.length === 0) {
    return new Map();
  }

  const products = await db.product.findMany({ where: where({ in: ids }), select: PRODUCT_SUMMARY_SELECT });

  return new Map(products.map((product) => [product.id, product]));
}
