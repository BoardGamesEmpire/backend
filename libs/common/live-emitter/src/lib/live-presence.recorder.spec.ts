import { LIVE_PRESENCE_HEARTBEAT_MS, LIVE_PRESENCE_TTL_MS } from '@bge/live';
import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { PresenceNamespace } from './live-presence.recorder';
import { LivePresenceRecorder } from './live-presence.recorder';

type Sent = { commands: unknown[][]; via: 'direct' | 'multi' };

/**
 * A client that records, in the order they were sent, every command and every
 * `multi()` batch. A batch counts as sent when `exec` is called.
 */
function recordingClient(options: { exec?: () => Promise<unknown> } = {}) {
  const sent: Sent[] = [];
  const client = {
    multi: jest.fn(() => {
      const commands: unknown[][] = [];
      const chain = {
        exec: jest.fn(() => {
          sent.push({ commands, via: 'multi' });
          return options.exec ? options.exec() : Promise.resolve([]);
        }),
        pexpire: (...args: unknown[]) => {
          commands.push(['pexpire', ...args]);
          return chain;
        },
        zadd: (...args: unknown[]) => {
          commands.push(['zadd', ...args]);
          return chain;
        },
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

  it('records this instance for a live topic when its room is created, with an expiry and a key lifetime', () => {
    const { recorder, sent } = attached();

    adapter.emit('create-room', 'topic:import:b1');

    expect(sent).toEqual([
      {
        commands: [
          ['zadd', key('import:b1'), NOW + LIVE_PRESENCE_TTL_MS, recorder.instanceId],
          ['pexpire', key('import:b1'), LIVE_PRESENCE_TTL_MS],
        ],
        via: 'multi',
      },
    ]);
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
      'multi:zadd',
      'direct:zrem',
      'multi:zadd',
    ]);
  });

  it('refreshes every held live topic on each heartbeat, in one batch, and no longer one that was deleted', () => {
    const { recorder, sent } = attached();
    adapter.emit('create-room', 'topic:a');
    adapter.emit('create-room', 'topic:b');
    adapter.emit('delete-room', 'topic:a');
    sent.length = 0;

    jest.advanceTimersByTime(LIVE_PRESENCE_HEARTBEAT_MS);

    expect(sent).toEqual([
      {
        commands: [
          ['zadd', key('b'), NOW + LIVE_PRESENCE_HEARTBEAT_MS + LIVE_PRESENCE_TTL_MS, recorder.instanceId],
          ['pexpire', key('b'), LIVE_PRESENCE_TTL_MS],
        ],
        via: 'multi',
      },
    ]);
  });

  it('sends nothing on a heartbeat while it holds no live topic', () => {
    const { client } = attached();

    jest.advanceTimersByTime(LIVE_PRESENCE_HEARTBEAT_MS * 3);

    expect(client.multi).not.toHaveBeenCalled();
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
        via: 'multi',
      },
    ]);
    expect(client.multi).toHaveBeenCalledTimes(3);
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
    client.multi.mockImplementation(() => {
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
