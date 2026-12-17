import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { COUNT_PRESENCE_SCRIPT } from './live-presence.scripts';
import { RedisLivePresence } from './redis-live.presence';

describe('RedisLivePresence (#1538)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function presenceOver(evaluate: jest.Mock): RedisLivePresence {
    return new RedisLivePresence({ eval: evaluate } as unknown as Redis);
  }

  // The script takes "now" from Redis, so this host's clock never enters the
  // count: a reader whose clock runs ahead of the api instances would otherwise
  // see their entries as already expired.
  it("counts with one script on the live topic's key, which reads the time from Redis, not from this host", async () => {
    const evaluate = jest.fn().mockResolvedValue(1);

    await presenceOver(evaluate).isWatched('import:b1');

    expect(evaluate).toHaveBeenCalledWith(COUNT_PRESENCE_SCRIPT, 1, 'bge:live:presence:import:b1');
    expect(COUNT_PRESENCE_SCRIPT).toContain("redis.call('TIME')");
  });

  it('answers true when an instance follows the live topic', async () => {
    await expect(presenceOver(jest.fn().mockResolvedValue(2)).isWatched('import:b1')).resolves.toBe(true);
  });

  it('answers false when no instance follows the live topic', async () => {
    await expect(presenceOver(jest.fn().mockResolvedValue(0)).isWatched('import:b1')).resolves.toBe(false);
  });

  it('answers true and warns, naming only the live topic, when Redis cannot be read: a wasted publish costs less than frames dropped on a guess', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(presenceOver(evaluate).isWatched('import:b1')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('topic=import:b1');
    expect(String(warn.mock.calls[0][0])).toContain('ECONNREFUSED');
  });

  // The sockets client's command timeout rejects a read Redis never answers
  // with this error (#1538), so a hung connection fails open like a refused one.
  it('answers true and warns when Redis holds the connection open but does not answer in time', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('Command timed out'));

    await expect(presenceOver(evaluate).isWatched('import:b1')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('Command timed out');
  });

  it('answers true and warns when the call throws before it is sent', async () => {
    const evaluate = jest.fn().mockImplementation(() => {
      throw new Error('client closed');
    });

    await expect(presenceOver(evaluate).isWatched('import:b1')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
