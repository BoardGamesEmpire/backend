import type { Redis } from '@bge/redis';
import { decode } from '@msgpack/msgpack';
import { Logger } from '@nestjs/common';
import { MessageType } from '@socket.io/redis-streams-emitter/dist/adapter-types';
import { EmitterLivePublisher } from './emitter-live.publisher';

// A value that must never reach a log line.
const DATA_MARKER = 'private-marker-7f3a';

function fakeClient(xadd: jest.Mock): Redis {
  // ioredis-style: no `sSubscribe`, so the emitter calls `xadd.call(client, args)`.
  return { xadd } as unknown as Redis;
}

/** The field pairs of an XADD call, after `socket.io MAXLEN ~ 10000 *`. */
function fieldsOf(args: unknown[]): Record<string, string> {
  const pairs = args.slice(5);
  const fields: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) {
    fields[String(pairs[i])] = String(pairs[i + 1]);
  }

  return fields;
}

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('EmitterLivePublisher (#1538)', () => {
  let warn: jest.SpyInstance;
  let debug: jest.SpyInstance;
  let unhandled: jest.Mock;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    jest.restoreAllMocks();
  });

  it('writes one broadcast to the adapter stream for the live topic room', () => {
    const xadd = jest.fn().mockResolvedValue('1-0');

    new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'import:job-started', { jobId: 'j1' });

    expect(xadd).toHaveBeenCalledTimes(1);
    const [args] = xadd.mock.calls[0];
    expect(args.slice(0, 5)).toEqual(['socket.io', 'MAXLEN', '~', 10_000, '*']);

    const fields = fieldsOf(args);
    expect(fields).toMatchObject({ nsp: '/live', type: String(MessageType.BROADCAST), uid: 'emitter' });

    const data = JSON.parse(fields['data']);
    expect(data.opts.rooms).toEqual(['topic:import:b1']);
    expect(data.packet.data).toEqual(['import:job-started', { data: { jobId: 'j1' }, topic: 'import:b1' }]);
  });

  it('logs a failed write at warn, naming the live topic and frame, and never throws', async () => {
    const xadd = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const publisher = new EmitterLivePublisher(fakeClient(xadd));

    expect(() => publisher.publish('import:b1', 'import:job-started', { marker: DATA_MARKER })).not.toThrow();
    await flushPromises();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('topic=import:b1'));
    expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('frame=import:job-started'));
    expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining('ECONNREFUSED'));
    expect(JSON.stringify([...warn.mock.calls, ...debug.mock.calls])).not.toContain(DATA_MARKER);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('logs a write that throws before it returns a promise as the same warn, without throwing', async () => {
    const xadd = jest.fn().mockImplementation(() => {
      throw new Error('client closed');
    });

    expect(() =>
      new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'import:job-failed', { marker: DATA_MARKER }),
    ).not.toThrow();
    await flushPromises();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('topic=import:b1 frame=import:job-failed'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(DATA_MARKER);
  });

  it('never logs the data on success', () => {
    const xadd = jest.fn().mockResolvedValue('1-0');

    new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'import:job-started', { marker: DATA_MARKER });

    expect(debug).toHaveBeenCalledWith(expect.stringContaining('topic=import:b1 frame=import:job-started'));
    expect(JSON.stringify([...debug.mock.calls, ...warn.mock.calls])).not.toContain(DATA_MARKER);
  });

  it('publishes data holding binary, in the encoding the adapter decodes', () => {
    const xadd = jest.fn().mockResolvedValue('1-0');

    new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'import:job-started', {
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(xadd).toHaveBeenCalledTimes(1);
    const data = fieldsOf(xadd.mock.calls[0][0])['data'];
    expect(data.startsWith('{')).toBe(false);

    // The adapter's `RedisStreamsAdapter.decode` reads a non-JSON `data` field
    // as base64 msgpack; decode it the same way.
    const message = decode(Buffer.from(data, 'base64')) as { packet: { data: unknown[] } };
    expect(message.packet.data).toEqual([
      'import:job-started',
      { data: { bytes: new Uint8Array([1, 2, 3]) }, topic: 'import:b1' },
    ]);
  });

  it('logs a reserved frame name at warn instead of throwing', () => {
    const xadd = jest.fn().mockResolvedValue('1-0');

    expect(() =>
      new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'disconnect', { marker: DATA_MARKER }),
    ).not.toThrow();

    expect(xadd).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('topic=import:b1 frame=disconnect'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(DATA_MARKER);
  });

  it('publishes data holding undefined without throwing, and logs no data', () => {
    const xadd = jest.fn().mockResolvedValue('1-0');

    expect(() =>
      new EmitterLivePublisher(fakeClient(xadd)).publish('import:b1', 'import:job-started', { gone: undefined }),
    ).not.toThrow();

    expect(xadd).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
