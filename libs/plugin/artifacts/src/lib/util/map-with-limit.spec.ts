import { mapWithLimit } from './map-with-limit';

/** Calls that finish only when released, to see how many run at once. */
const held = () => {
  const started: number[] = [];
  const releases: (() => void)[] = [];
  const run = (item: number) => {
    started.push(item);

    return new Promise<number>((resolve) => releases.push(() => resolve(item * 10)));
  };

  return { started, releases, run };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('mapWithLimit', () => {
  it('runs no more than the limit at once, and keeps the order of the items', async () => {
    const { started, releases, run } = held();

    const mapped = mapWithLimit([1, 2, 3], 2, run);
    await settle();
    expect(started).toEqual([1, 2]);

    releases[1]?.();
    await settle();
    expect(started).toEqual([1, 2, 3]);

    releases[2]?.();
    releases[0]?.();

    await expect(mapped).resolves.toEqual([10, 20, 30]);
  });

  it('starts no more once one has thrown', async () => {
    const started: number[] = [];

    await expect(
      mapWithLimit([1, 2, 3], 1, (item) => {
        started.push(item);

        return Promise.reject(new Error('refused'));
      }),
    ).rejects.toThrow('refused');
    expect(started).toEqual([1]);
  });

  it('answers an empty list for no items', async () => {
    await expect(mapWithLimit([], 4, () => Promise.resolve(1))).resolves.toEqual([]);
  });
});
