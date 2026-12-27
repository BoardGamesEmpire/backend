import {
  parseServerLogTopic,
  SERVER_LOG_LEVELS,
  serverLogChannel,
  ServerLogFrames,
  serverLogMessageSchema,
  serverLogTopic,
} from './server-log';

describe('the server log live topics (#876)', () => {
  it.each(SERVER_LOG_LEVELS)("names the %s level's topic, and reads the level back from it", (level) => {
    expect(serverLogTopic(level)).toBe(`server:logs:${level}`);
    expect(parseServerLogTopic(serverLogTopic(level))).toBe(level);
  });

  it.each([
    'server:logs',
    'server:logs:',
    'server:logs:INFO',
    'server:logs:info:x',
    'server:logs:silent',
    'import:info',
  ])('reads no level from %s', (topic) => {
    expect(parseServerLogTopic(topic)).toBeNull();
  });

  // Redis pub/sub is shared by every database, so two servers on one Redis
  // would otherwise read each other's logs.
  it("carries the Redis database's number in the channel name", () => {
    expect(serverLogChannel(0)).toBe('bge:server-logs:0');
    expect(serverLogChannel(12)).toBe('bge:server-logs:12');
  });

  it('names the frame a batch of records arrives in', () => {
    expect(ServerLogFrames.Records).toBe('server-logs:records');
  });
});

describe('serverLogMessageSchema (#876)', () => {
  const record = { fields: { context: 'Test' }, message: 'a line', time: 1_763_380_800_000, truncated: false };
  const message = { instance: 'i-1', levels: { info: { dropped: 0, records: [record] } }, processRole: 'worker' };

  it('accepts one flush of one process, with only some levels in it', () => {
    expect(serverLogMessageSchema.parse(message)).toEqual(message);
  });

  it('accepts a record with no message', () => {
    const unread = { ...record, message: null };

    expect(
      serverLogMessageSchema.safeParse({ ...message, levels: { error: { dropped: 2, records: [unread] } } }).success,
    ).toBe(true);
  });

  it.each([
    ['a process role it does not know', { ...message, processRole: 'bgg' }],
    ['a level it does not know', { ...message, levels: { silent: { dropped: 0, records: [] } } }],
    ['a level with no records list', { ...message, levels: { info: { dropped: 0 } } }],
    ['a record with no time', { ...message, levels: { info: { dropped: 0, records: [{ ...record, time: 'now' }] } } }],
    ['no instance', { levels: {}, processRole: 'api' }],
  ])('refuses %s', (_, value) => {
    expect(serverLogMessageSchema.safeParse(value).success).toBe(false);
  });
});
