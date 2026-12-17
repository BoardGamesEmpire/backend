import { LIVE_PRESENCE_HEARTBEAT_MS, LIVE_PRESENCE_TTL_MS } from '@bge/live';
import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { PresenceNamespace } from './live-presence.recorder';
import { LivePresenceRecorder } from './live-presence.recorder';
import { WRITE_PRESENCE_SCRIPT } from './live-presence.scripts';

type Sent = { commands: unknown[][]; via: 'direct' | 'pipeline' };

/**
 * A client that records, in the order they were sent, every command and every
 * `pipeline()` batch. A batch counts as sent when `exec` is called.
 */
function recordingClient(options: { exec?: () => Promise<unknown> } = {}) {
  const sent: Sent[] = [];
  const client = {
    pipeline: jest.fn(() => {
      const commands: unknown[][] = [];
      const chain = {
        eval: (...args: unknown[]) => {
          commands.push(['eval', ...args]);
          return chain;
        },
        exec: jest.fn(() => {
          sent.push({ commands, via: 'pipeline' });
          return options.exec ? options.exec() : Promise.resolve([]);
        }),
        zrem: (...args: unknown[]) => {
          commands.push(['zrem', ...args]);
          return chain;
        },
      };

      return chain;
    }),
    zrem: jest.fn((...args: unknown[]) => {
      sent.push({ commands: [['zrem', ...args]], via: 'direct' });
      return Promise.resolve(1);
    }),
  };

  return { client, sent };
}

function namespaceOver(adapter: EventEmitter): PresenceNamespace {
  return { adapter };
}

const NOW = new Date('2026-12-14T10:00:00Z').getTime();
const key = (topic: string) => `bge:live:presence:${topic}`;

/** The write of one live topic's entry: the script, its key, this instance and how long the entry lasts. */
const entryWrite = (topic: string, instanceId: string) => [
  'eval',
  WRITE_PRESENCE_SCRIPT,
  1,
  key(topic),
  instanceId,
  LIVE_PRESENCE_TTL_MS,
];

describe('LivePresenceRecorder (#1538)', () => {
  let adapter: EventEmitter;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    adapter = new EventEmitter();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function attached(options?: Parameters<typeof recordingClient>[0]) {
    const { client, sent } = recordingClient(options);
    const recorder = new LivePresenceRecorder(client as unknown as Redis);
    recorder.attach(namespaceOver(adapter));

    return { client, recorder, sent };
  }

  it('records this instance for a live topic when its room is created, sending how long the entry lasts rather than when it ends', () => {
    const { recorder, sent } = attached();

    adapter.emit('create-room', 'topic:import:b1');

    expect(sent).toEqual([{ commands: [entryWrite('import:b1', recorder.instanceId)], via: 'pipeline' }]);
  });

  // Redis's own clock scores every entry, so the hosts' clocks never meet; and
  // expired entries go, so those of instances that died don't pile up while
  // another instance keeps the key alive. The e2e suite runs the script.
  it('writes with a script that scores the entry on Redis time and drops expired entries first', () => {
    expect(WRITE_PRESENCE_SCRIPT).toContain("redis.call('TIME')");
    expect(WRITE_PRESENCE_SCRIPT.indexOf('ZREMRANGEBYSCORE')).toBeGreaterThan(-1);
    expect(WRITE_PRESENCE_SCRIPT.indexOf('ZREMRANGEBYSCORE')).toBeLessThan(WRITE_PRESENCE_SCRIPT.indexOf('ZADD'));
  });

  it('ignores a room that is not a live topic room, such as a socket own room or a user room', () => {
    const { sent } = attached();

    adapter.emit('create-room', 'user:u1');
    adapter.emit('create-room', 'session:s1');
    adapter.emit('create-room', 'dG9hc3Q');
    adapter.emit('delete-room', 'user:u1');

    expect(sent).toEqual([]);
  });

  it('removes this instance when the last socket leaves the live topic room, however it left', () => {
    const { recorder, sent } = attached();

    adapter.emit('delete-room', 'topic:import:b1');

    expect(sent).toEqual([{ commands: [['zrem', key('import:b1'), recorder.instanceId]], via: 'direct' }]);
  });

  it('sends writes in the order the room events happened, so a quick delete after a create cannot be undone by a late add', () => {
    const { sent } = attached();

    adapter.emit('create-room', 'topic:import:b1');
    adapter.emit('delete-room', 'topic:import:b1');
    adapter.emit('create-room', 'topic:import:b1');

    expect(sent.map((entry) => `${entry.via}:${entry.commands[0][0]}`)).toEqual([
      'pipeline:eval',
      'direct:zrem',
      'pipeline:eval',
    ]);
  });

  it('refreshes every held live topic on each heartbeat, in one batch, and no longer one that was deleted', () => {
    const { recorder, sent } = attached();
    adapter.emit('create-room', 'topic:a');
    adapter.emit('create-room', 'topic:b');
    adapter.emit('delete-room', 'topic:a');
    sent.length = 0;

    jest.advanceTimersByTime(LIVE_PRESENCE_HEARTBEAT_MS);

    expect(sent).toEqual([{ commands: [entryWrite('b', recorder.instanceId)], via: 'pipeline' }]);
  });

  it('sends nothing on a heartbeat while it holds no live topic', () => {
    const { client } = attached();

    jest.advanceTimersByTime(LIVE_PRESENCE_HEARTBEAT_MS * 3);

    expect(client.pipeline).not.toHaveBeenCalled();
  });

  it('does not keep the process alive for its heartbeat', () => {
    const unref = jest.fn();
    jest.spyOn(global, 'setInterval').mockReturnValue({ unref } as unknown as NodeJS.Timeout);

    attached();

    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('removes every held live topic in one batch on shutdown and stops its heartbeat', async () => {
    const { client, recorder, sent } = attached();
    adapter.emit('create-room', 'topic:a');
    adapter.emit('create-room', 'topic:b');
    sent.length = 0;

    await recorder.beforeApplicationShutdown();
    jest.advanceTimersByTime(LIVE_PRESENCE_HEARTBEAT_MS * 2);

    expect(sent).toEqual([
      {
        commands: [
          ['zrem', key('a'), recorder.instanceId],
          ['zrem', key('b'), recorder.instanceId],
        ],
        via: 'pipeline',
      },
    ]);
    expect(client.pipeline).toHaveBeenCalledTimes(3);
  });

  // The sockets client's command timeout rejects a cleanup Redis never answers
  // (#1538), so a hung Redis costs a warning, not the shutdown.
  it('finishes shutdown with a warning when Redis does not answer the cleanup in time', async () => {
    const { recorder } = attached({ exec: () => Promise.reject(new Error('Command timed out')) });
    adapter.emit('create-room', 'topic:a');
    await jest.advanceTimersByTimeAsync(0);
    warn.mockClear();

    await expect(recorder.beforeApplicationShutdown()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('Command timed out');
  });

  it('records nothing after shutdown, as the sockets closing then must not write to a client about to quit', async () => {
    const { recorder, sent } = attached();
    await recorder.beforeApplicationShutdown();
    sent.length = 0;

    adapter.emit('create-room', 'topic:a');
    adapter.emit('delete-room', 'topic:a');

    expect(sent).toEqual([]);
  });

  it('warns, naming only the live topic, when a write fails, and still sends the next one', async () => {
    const exec = jest.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValue([]);
    const { sent } = attached({ exec });

    adapter.emit('create-room', 'topic:import:b1');
    await jest.advanceTimersByTimeAsync(0);
    adapter.emit('create-room', 'topic:import:b2');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('topic=import:b1');
    expect(String(warn.mock.calls[0][0])).toContain('ECONNREFUSED');
    expect(sent).toHaveLength(2);
  });

  it('warns when a command in a batch fails although the batch itself was delivered', async () => {
    attached({ exec: () => Promise.resolve([[new Error('WRONGTYPE'), null]]) });

    adapter.emit('create-room', 'topic:import:b1');
    await jest.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('WRONGTYPE');
  });

  it('never throws into the room event, which would break the socket joining or leaving its room', () => {
    const { client } = attached();
    client.pipeline.mockImplementation(() => {
      throw new Error('client closed');
    });
    client.zrem.mockImplementation(() => {
      throw new Error('client closed');
    });

    expect(() => adapter.emit('create-room', 'topic:import:b1')).not.toThrow();
    expect(() => adapter.emit('delete-room', 'topic:import:b1')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
