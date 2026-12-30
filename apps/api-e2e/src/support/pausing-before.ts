import type { Prisma } from '@bge/database';

/** The `tx.product` calls a write can be paused before. */
export type ProductCall = 'create' | 'update' | 'updateMany';

/**
 * `tx`, with the `nth` call of its `product[method]` held back until `pause`
 * resolves, so a test can act while a write holds what it has locked by then
 * (#1571).
 */
export function pausingBefore(
  tx: Prisma.TransactionClient,
  method: ProductCall,
  nth: number,
  pause: () => Promise<void>,
): Prisma.TransactionClient {
  let calls = 0;
  const product = new Proxy(tx.product, {
    get: (delegate, property) =>
      property === method
        ? async (args: unknown) => {
            calls += 1;
            if (calls === nth) {
              await pause();
            }

            return Reflect.apply(delegate[method], delegate, [args]);
          }
        : Reflect.get(delegate, property),
  });

  return new Proxy(tx, {
    get: (client, property) => (property === 'product' ? product : Reflect.get(client, property)),
  });
}
