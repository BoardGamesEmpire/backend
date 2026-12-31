import { firstValueFrom, Observable, of, Subject, throwError } from 'rxjs';
import { ProductIdsCache } from './product-ids.cache';
import type { BggThingId } from './types';

const IDS: BggThingId[] = ['thing:1', 'thing:2'];

describe('ProductIdsCache (#1576)', () => {
  let cache: ProductIdsCache;

  beforeEach(() => {
    cache = new ProductIdsCache();
  });

  afterEach(() => jest.useRealTimers());

  const read = (gameId: `family:${number}`, load = jest.fn(() => of(IDS))) =>
    firstValueFrom(cache.get(gameId, load)).then((ids) => ({ ids, load }));

  it('loads a game’s ids once, and answers them again from the cache', async () => {
    const load = jest.fn(() => of(IDS));

    await read('family:1', load);
    const { ids } = await read('family:1', load);

    expect(ids).toEqual(IDS);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('shares one load between two callers at once', async () => {
    const answer = new Subject<BggThingId[]>();
    const load = jest.fn(() => answer);

    const both = Promise.all([read('family:1', load as never), read('family:1', load as never)]);
    answer.next(IDS);
    answer.complete();

    expect((await both).map(({ ids }) => ids)).toEqual([IDS, IDS]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  // A load nothing waits for any more stops, as every call to BGG does (#1082).
  it('aborts the load a sole caller leaves, and loads again for the next', () => {
    const abort = jest.fn();
    const load = jest.fn(() => new Observable<BggThingId[]>(() => abort));

    cache.get('family:1', load).subscribe().unsubscribe();
    expect(abort).toHaveBeenCalledTimes(1);

    cache.get('family:1', load).subscribe().unsubscribe();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('answers the caller that stays when the other leaves', () => {
    const answer = new Subject<BggThingId[]>();
    const load = jest.fn(() => answer);
    const stayed = jest.fn();

    const leaving = cache.get('family:1', load).subscribe();
    cache.get('family:1', load).subscribe(stayed);
    leaving.unsubscribe();
    answer.next(IDS);

    expect(stayed).toHaveBeenCalledWith(IDS);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loads again after 5 minutes', async () => {
    jest.useFakeTimers({ now: 0 });
    const load = jest.fn(() => of(IDS));

    await read('family:1', load);
    jest.setSystemTime(5 * 60_000 - 1);
    await read('family:1', load);
    expect(load).toHaveBeenCalledTimes(1);

    jest.setSystemTime(5 * 60_000);
    await read('family:1', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('doesn’t keep a failed load', async () => {
    await expect(firstValueFrom(cache.get('family:1', () => throwError(() => new Error('down'))))).rejects.toThrow(
      'down',
    );

    expect((await read('family:1')).load).toHaveBeenCalledTimes(1);
  });

  it('doesn’t keep a line BGG has none of', async () => {
    await firstValueFrom(cache.get('family:1', () => of(undefined)));

    expect((await read('family:1')).load).toHaveBeenCalledTimes(1);
  });

  it('keeps at most 50 games, dropping the oldest first', async () => {
    for (let game = 1; game <= 51; game++) {
      await read(`family:${game}`);
    }

    // Checked newest first, since loading a dropped one drops another.
    expect((await read('family:51')).load).not.toHaveBeenCalled();
    expect((await read('family:2')).load).not.toHaveBeenCalled();
    expect((await read('family:1')).load).toHaveBeenCalledTimes(1);
  });
});
