import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { RedisLivePresence } from './redis-live.presence';

describe('RedisLivePresence (#1538)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-14T10:00:00Z') });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function presenceOver(zcount: jest.Mock): RedisLivePresence {
    return new RedisLivePresence({ zcount } as unknown as Redis);
  }

  it('counts only the entries that have not expired, by asking for scores from now on', async () => {
    const zcount = jest.fn().mockResolvedValue(1);

    await presenceOver(zcount).isWatched('import:b1');

    expect(zcount).toHaveBeenCalledWith('bge:live:presence:import:b1', Date.now(), '+inf');
  });

  it('answers true when an instance follows the live topic', async () => {
    await expect(presenceOver(jest.fn().mockResolvedValue(2)).isWatched('import:b1')).resolves.toBe(true);
  });

  it('answers false when no instance follows the live topic', async () => {
    await expect(presenceOver(jest.fn().mockResolvedValue(0)).isWatched('import:b1')).resolves.toBe(false);
  });

  it('answers true and warns, naming only the live topic, when Redis cannot be read: a wasted publish costs less than frames dropped on a guess', async () => {
    const zcount = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(presenceOver(zcount).isWatched('import:b1')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('topic=import:b1');
    expect(String(warn.mock.calls[0][0])).toContain('ECONNREFUSED');
  });

  it('answers true and warns when the call throws before it is sent', async () => {
    const zcount = jest.fn().mockImplementation(() => {
      throw new Error('client closed');
    });

    await expect(presenceOver(zcount).isWatched('import:b1')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
