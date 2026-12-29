import type { Prisma } from '../client';
import { PRODUCT_SUMMARY_SELECT, readShownProducts, SHOWABLE_PRODUCT } from './product-summary';

/** A stand-in for the Product read rule a service composes. */
const READABLE: Prisma.ProductWhereInput = { id: 'sentinel-product-rule' };

const OWN_READ = (...ids: string[]) => ({ where: { id: { in: ids } }, select: PRODUCT_SUMMARY_SELECT });
const OTHERS_READ = (...ids: string[]) => ({
  where: { AND: [{ id: { in: ids } }, SHOWABLE_PRODUCT, READABLE] },
  select: PRODUCT_SUMMARY_SELECT,
});

describe('readShownProducts (#1573)', () => {
  /** A db whose own-row read finds `own`, and whose read for other rows finds `others`. */
  const stubDb = ({ others = [], own = [] }: { others?: string[]; own?: string[] }) => {
    const findMany = jest.fn(async ({ where }: { where: Prisma.ProductWhereInput }) =>
      ('AND' in where ? others : own).map((id) => ({ id, title: `Title of ${id}` })),
    );

    return { db: { product: { findMany } } as never as Parameters<typeof readShownProducts>[0], findMany };
  };

  it('reads the products of the reader’s own rows by id alone, with no read rule and no deletion filter', async () => {
    const { db, findMany } = stubDb({ own: ['p1'] });

    const shown = await readShownProducts(db, [{ ownRow: true, productId: 'p1' }], READABLE);

    expect(shown({ ownRow: true, productId: 'p1' })).toMatchObject({ id: 'p1' });
    expect(findMany.mock.calls).toEqual([[OWN_READ('p1')]]);
  });

  it('reads the products of other rows only while they can be shown and the reader may read them', async () => {
    const { db, findMany } = stubDb({ others: ['p1'] });

    const shown = await readShownProducts(
      db,
      [
        { ownRow: false, productId: 'p1' },
        { ownRow: false, productId: 'p2' },
      ],
      READABLE,
    );

    expect(shown({ ownRow: false, productId: 'p1' })).toMatchObject({ id: 'p1' });
    expect(shown({ ownRow: false, productId: 'p2' })).toBeNull();
    expect(findMany.mock.calls).toEqual([[OTHERS_READ('p1', 'p2')]]);
  });

  it('answers a product named by an own row and by another’s by each row’s own rule', async () => {
    const { db } = stubDb({ own: ['p1'], others: [] });

    const shown = await readShownProducts(
      db,
      [
        { ownRow: true, productId: 'p1' },
        { ownRow: false, productId: 'p1' },
      ],
      READABLE,
    );

    expect(shown({ ownRow: true, productId: 'p1' })).toMatchObject({ id: 'p1' });
    expect(shown({ ownRow: false, productId: 'p1' })).toBeNull();
  });

  it('reads a product named more than once only once', async () => {
    const { db, findMany } = stubDb({ own: ['p1'], others: ['p2'] });
    const references = [
      { ownRow: true, productId: 'p1' },
      { ownRow: false, productId: 'p2' },
    ];

    await readShownProducts(db, [...references, ...references], READABLE);

    expect(findMany.mock.calls).toEqual([[OWN_READ('p1')], [OTHERS_READ('p2')]]);
  });

  it('reads nothing when no row names a product', async () => {
    const { db, findMany } = stubDb({});

    const shown = await readShownProducts(db, [], READABLE);

    expect(findMany).not.toHaveBeenCalled();
    expect(shown({ ownRow: true, productId: 'p1' })).toBeNull();
  });
});
