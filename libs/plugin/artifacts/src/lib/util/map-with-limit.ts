/**
 * `Promise.all` over `items`, with no more than `limit` of them running at
 * once. Once one has thrown, no more are started (#1101).
 */
export const mapWithLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  // One iterator for every worker, so each item is taken once.
  const queue = items.entries();
  let failed = false;
  const worker = async (): Promise<void> => {
    for (const [position, item] of queue) {
      results[position] = await run(item).catch((err: unknown) => {
        failed = true;
        throw err;
      });

      if (failed) {
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
};
