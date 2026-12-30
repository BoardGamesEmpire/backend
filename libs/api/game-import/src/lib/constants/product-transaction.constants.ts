/**
 * The timeout of every transaction here that takes a product's lock (#1576).
 * Prisma counts the wait for the lock, and another import of the product, one
 * with many versions, can hold it for longer than Prisma's default of 5 s. The
 * jobs have one attempt, so a timeout fails the import.
 */
export const PRODUCT_TRANSACTION_TIMEOUT_MS = 60_000;
