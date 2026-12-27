import { livePresenceKey } from '@bge/live';
import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { countFollowers } from './count-followers';
import { COUNT_PRESENCE_SCRIPT } from './live-presence.scripts';

type Reply = [error: Error | null, result: unknown];

describe('countFollowers (#876)', () => {
  let logged: jest.SpyInstance[];

  beforeEach(() => {
    logged = (['error', 'warn', 'log', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
  });

  // It is called to find out whether to publish log lines, so a line about
  // its own failure would be one more record for the same broken Redis.
  afterEach(() => {
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
    }

    jest.restoreAllMocks();
  });

  function clientAnswering(exec: jest.Mock) {
    const pipeline = { eval: jest.fn(), exec };
    const client = { pipeline: jest.fn(() => pipeline) };

    return { client, evaluate: pipeline.eval, redis: client as unknown as Redis };
  }

  const replies = (...counts: number[]): Reply[] => counts.map((count) => [null, count]);

  it("counts in one pipeline, with one script on each live topic's key", async () => {
    const exec = jest.fn().mockResolvedValue(replies(0, 2));
    const { client, evaluate, redis } = clientAnswering(exec);

    await countFollowers(redis, ['import:a', 'import:b']);

    expect(client.pipeline).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls).toEqual([
      [COUNT_PRESENCE_SCRIPT, 1, livePresenceKey('import:a')],
      [COUNT_PRESENCE_SCRIPT, 1, livePresenceKey('import:b')],
    ]);
  });

  it("answers each live topic's count, in the order asked", async () => {
    const { redis } = clientAnswering(jest.fn().mockResolvedValue(replies(3, 0, 1)));

    await expect(countFollowers(redis, ['a', 'b', 'c'])).resolves.toEqual([3, 0, 1]);
  });

  it('rejects when the pipeline does', async () => {
    const { redis } = clientAnswering(jest.fn().mockRejectedValue(new Error('Connection is closed.')));

    await expect(countFollowers(redis, ['a'])).rejects.toThrow('Connection is closed.');
  });

  // A command that times out is an entry of an answered pipeline, not a
  // rejection of it.
  it("rejects when any live topic's entry holds an error", async () => {
    const { redis } = clientAnswering(
      jest.fn().mockResolvedValue([
        [null, 1],
        [new Error('Command timed out'), undefined],
      ]),
    );

    await expect(countFollowers(redis, ['a', 'b'])).rejects.toThrow('Command timed out');
  });

  it('rejects when the pipeline answers nothing', async () => {
    const { redis } = clientAnswering(jest.fn().mockResolvedValue(null));

    await expect(countFollowers(redis, ['a'])).rejects.toThrow('answered nothing');
  });
});
