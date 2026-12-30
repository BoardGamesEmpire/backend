import type { GameData, ProductData } from '@boardgamesempire/proto-gateway';

/**
 * Helper used by GameImportProcessor to extract GameData from its
 * fetch child's return value.
 */
export function extractGameDataFromChildren(childValues: Record<string, unknown>): GameData {
  return fetchedValue<GameData>(childValues, 'GameData');
}

/** The ProductData a product's fetch child returned (#1576). */
export function extractProductDataFromChildren(childValues: Record<string, unknown>): ProductData {
  return fetchedValue<ProductData>(childValues, 'ProductData');
}

/** A job has one fetch child, so what it returned is the one value with an external id and a title. */
function fetchedValue<T>(childValues: Record<string, unknown>, name: string): T {
  const fetched = Object.values(childValues).find(
    (value): value is T => value !== null && typeof value === 'object' && 'externalId' in value && 'title' in value,
  );

  if (!fetched) {
    throw new Error(`No ${name} found in child values — fetch child either failed or returned wrong shape`);
  }

  return fetched;
}
