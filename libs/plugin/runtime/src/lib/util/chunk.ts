/**
 * The items in order, cut into runs of at most `size`: the last run holds
 * what is left. Private to the plugin runtime, for the writes and reads that
 * bound how many rows or ids one statement carries (#67, #1645).
 */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const parts: T[][] = [];

  for (let start = 0; start < items.length; start += size) {
    parts.push(items.slice(start, start + size));
  }

  return parts;
}
