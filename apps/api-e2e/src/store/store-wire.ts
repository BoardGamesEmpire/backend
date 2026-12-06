import { z } from 'zod';

/**
 * A store as the wire shows it (#933). Strict, so a `key` (internal to the
 * server), who added the store, or any other field that leaks onto the wire
 * fails the parse instead of passing unseen.
 */
export const storeWireSchema = z
  .object({
    clientRequestId: z.string().min(1).nullable(),
    id: z.string().min(1),
    name: z.string().min(1),
    retiredAt: z.string().datetime().nullable(),
    siteUrl: z.string().url().nullable(),
  })
  .strict();

export type StoreWire = z.infer<typeof storeWireSchema>;

/** The body of `GET /stores`. */
export const listStoresWireSchema = z.object({ stores: z.array(storeWireSchema) }).strict();

/** The body every store write answers. */
export const storeResponseWireSchema = z.object({ store: storeWireSchema }).strict();
