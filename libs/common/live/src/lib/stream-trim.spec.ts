import type { StreamTrimClient } from './stream-trim';
import { trimStreamByAge } from './stream-trim';

describe('trimStreamByAge (#1546)', () => {
  let client: { time: jest.Mock; xTrim: jest.Mock };

  beforeEach(() => {
    // Seconds and microseconds, as `TIME` answers.
    client = { time: jest.fn().mockResolvedValue(['1000', '500000']), xTrim: jest.fn().mockResolvedValue(3) };
  });

  const trim = (retentionMs: number) => trimStreamByAge(client as unknown as StreamTrimClient, 'a-stream', retentionMs);

  it("removes exactly the entries older than the retention, by Redis's clock", async () => {
    await trim(300_000);

    expect(client.xTrim.mock.calls).toEqual([['a-stream', 'MINID', 700_500, { strategyModifier: '=' }]]);
  });

  it('counts whole milliseconds, which is what an entry id holds', async () => {
    client.time.mockResolvedValue(['1000', '1999']);

    await trim(1);

    expect(client.xTrim.mock.calls[0][2]).toBe(1_000_000);
  });

  it('rejects, trimming nothing, when Redis will not tell the time', async () => {
    client.time.mockRejectedValue(new Error('gone'));

    await expect(trim(1)).rejects.toThrow('gone');
    expect(client.xTrim).not.toHaveBeenCalled();
  });
});
