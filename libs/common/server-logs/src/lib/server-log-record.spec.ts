import { Writable } from 'node:stream';
import pino from 'pino';
import { heldForm, levelOfLine, toServerLogRecord } from './server-log-record';

const NOW = 1_763_380_800_000;

/** A line as pino writes it: the level first, then the time. */
const lineOf = (entry: Record<string, unknown>): string =>
  `${JSON.stringify({ level: 30, time: NOW - 1000, ...entry })}\n`;

describe('server log records (#876)', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(NOW));

  afterEach(() => jest.restoreAllMocks());

  describe('levelOfLine', () => {
    it.each([
      [10, 'trace'],
      [20, 'debug'],
      [30, 'info'],
      [40, 'warn'],
      [50, 'error'],
      [60, 'fatal'],
    ])("reads pino's leading level %i as %s", (value, level) => {
      expect(levelOfLine(`{"level":${value},"msg":"x"}\n`)).toBe(level);
    });

    it('reads the level of a line pino wrote', () => {
      const lines: string[] = [];
      const destination = new Writable({
        write: (chunk, _encoding, done) => {
          lines.push(String(chunk));
          done();
        },
      });

      pino({ mixin: () => ({ trace_id: 'abc' }) }, destination).warn('careful');

      expect(levelOfLine(lines[0])).toBe('warn');
    });

    // Every line passes here while anyone follows any level, so it is read
    // from the line's start alone.
    it('reads it without parsing the line', () => {
      const parse = jest.spyOn(JSON, 'parse');

      expect(levelOfLine('{"level":50,"msg":"unterminated')).toBe('error');
      expect(parse).not.toHaveBeenCalled();
    });

    it.each([
      ['a custom level', '{"level":35,"msg":"x"}'],
      ['a custom level past the standard ones', '{"level":300,"msg":"x"}'],
      ['a level that is not a number', '{"level":"info","msg":"x"}'],
      ['a line that does not start with the level', '{"msg":"x","level":30}'],
      ['text that is not a log line', 'level 30'],
      ['an empty line', ''],
    ])('answers null for %s', (_, line) => {
      expect(levelOfLine(line)).toBeNull();
    });
  });

  describe('toServerLogRecord', () => {
    it("leaves out request and response headers and the client's address (#876)", () => {
      const record = toServerLogRecord(
        lineOf({
          msg: 'request completed',
          req: {
            headers: { 'user-agent': 'test' },
            method: 'GET',
            remoteAddress: '203.0.113.7',
            remotePort: 51234,
            url: '/api/games',
          },
          res: { headers: { 'content-type': 'application/json' }, statusCode: 200 },
        }),
      );

      expect(record.fields).toEqual({ req: { method: 'GET', url: '/api/games' }, res: { statusCode: 200 } });
      expect(record.truncated).toBe(false);
    });

    it('carries the message and time apart, and keeps what says where the line is from', () => {
      const record = toServerLogRecord(
        lineOf({
          context: 'GameService',
          err: { message: 'boom', stack: 'Error: boom', type: 'Error' },
          hostname: 'host-1',
          msg: 'it failed',
          pid: 42,
          service: 'bge-api',
          span_id: 'span',
          trace_id: 'trace',
        }),
      );

      expect(record).toEqual({
        fields: {
          context: 'GameService',
          err: { message: 'boom', stack: 'Error: boom', type: 'Error' },
          span_id: 'span',
          trace_id: 'trace',
        },
        message: 'it failed',
        time: NOW - 1000,
        truncated: false,
      });
    });

    // pino copies every enumerable property of an error, and redaction names
    // exact paths, so an HTTP or gRPC client's error brings its request along.
    it("keeps an error's type, message, stack and code, and nothing else of it (#876)", () => {
      const kept = { code: 'ECONNREFUSED', message: 'boom', stack: 'Error: boom', type: 'Error' };
      const { fields } = toServerLogRecord(
        lineOf({
          err: {
            ...kept,
            aggregateErrors: [{ headers: { authorization: 'secret' } }],
            body: { password: 'secret' },
            config: { headers: { authorization: 'secret' } },
            headers: { cookie: 'secret' },
            metadata: { authorization: 'secret' },
            req: { headers: { authorization: 'secret' }, socket: { remoteAddress: 'secret' } },
          },
        }),
      );

      expect(fields).toEqual({ err: kept });
    });

    it.each([
      ['a gRPC status code, which is a number', { code: 14, message: 'boom' }, { code: 14, message: 'boom' }],
      ['none of the four that is an object', { code: { a: 1 }, message: ['x'], stack: null, type: true }, {}],
      ['nothing of a list', [{ headers: { authorization: 'secret' } }], {}],
    ])('keeps, of an error, %s (#876)', (_, err, kept) => {
      expect(toServerLogRecord(lineOf({ err })).fields).toEqual({ err: kept });
    });

    // A key copied by assignment would set the object's prototype and vanish.
    it('keeps a field named __proto__', () => {
      const record = toServerLogRecord('{"level":30,"time":1,"__proto__":{"a":1}}');

      expect(JSON.stringify(record.fields)).toBe('{"__proto__":{"a":1}}');
    });

    it('cuts a record over 16,384 characters down to its message, context and error', () => {
      const record = toServerLogRecord(
        lineOf({
          context: 'c'.repeat(500),
          err: {
            code: 'x'.repeat(9000),
            message: 'm'.repeat(9000),
            stack: 's'.repeat(9000),
            type: 't'.repeat(500),
          },
          msg: 'g'.repeat(9000),
          payload: 'p'.repeat(9000),
          trace_id: 'trace',
        }),
      );

      expect(record).toEqual({
        fields: {
          context: 'c'.repeat(200),
          err: {
            code: 'x'.repeat(200),
            message: 'm'.repeat(4000),
            stack: 's'.repeat(4000),
            type: 't'.repeat(200),
          },
        },
        message: 'g'.repeat(4000),
        time: NOW - 1000,
        truncated: true,
      });
    });

    it('keeps a record of 16,384 characters whole, and cuts one a character longer', () => {
      const atLimit = (length: number) => toServerLogRecord(lineOf({ payload: 'p'.repeat(length) }));
      const overhead = JSON.stringify(atLimit(0)).length;

      expect(atLimit(16_384 - overhead).truncated).toBe(false);
      expect(atLimit(16_385 - overhead).truncated).toBe(true);
    });

    it.each([
      ['a context and an error that are not strings and an object', { context: { a: 1 }, err: 'text' }, {}],
      [
        'error fields that are neither strings nor numbers',
        { err: { code: 14, message: true, stack: null, type: ['x'] } },
        { err: { code: 14 } },
      ],
    ])('keeps nothing else of a cut record with %s', (_, entry, fields) => {
      const record = toServerLogRecord(lineOf({ ...entry, payload: 'p'.repeat(20_000) }));

      expect(record).toEqual({ fields, message: null, time: NOW - 1000, truncated: true });
    });

    // JSON writes a control character as six, so the cuts alone would leave a
    // record several times over the limit.
    it('holds a cut record to 16,384 characters, whatever its strings need escaping', () => {
      // Each still past its cut, in a line short enough to be parsed.
      const escaped = '\u0000'.repeat(5000);
      const record = toServerLogRecord(
        lineOf({ context: escaped, err: { message: escaped, stack: escaped, type: escaped }, msg: escaped }),
      );

      expect(record.truncated).toBe(true);
      expect(record.message?.length).toBeGreaterThan(0);
      expect(JSON.stringify(record).length).toBeLessThanOrEqual(16_384);
    });

    it('does not parse a line over 262,144 characters, and reads only its time', () => {
      const line = lineOf({ msg: 'x'.repeat(262_144) });
      const parse = jest.spyOn(JSON, 'parse');

      const record = toServerLogRecord(line);

      expect(record).toEqual({ fields: {}, message: null, time: NOW - 1000, truncated: true });
      expect(parse).not.toHaveBeenCalled();
    });

    it.each([
      ['invalid JSON', '{"level":30,'],
      ['null', 'null'],
      ['a list', '[]'],
      ['a string', '"text"'],
    ])('answers %s, which is no JSON object, with an empty cut record', (_, line) => {
      expect(toServerLogRecord(line)).toEqual({ fields: {}, message: null, time: NOW, truncated: true });
    });

    it.each([
      ['{"req":null}', { req: null }],
      ['{"req":"x","res":5}', { req: 'x', res: 5 }],
      ['{"err":"text"}', { err: 'text' }],
      ['{"err":null}', { err: null }],
      ['{"req":[{"headers":1}]}', { req: [{ headers: 1 }] }],
      ['{"msg":{"a":1}}', {}],
    ])('never throws, whatever the line holds: %s (#876)', (line, fields) => {
      expect(toServerLogRecord(line)).toEqual({ fields, message: null, time: NOW, truncated: false });
    });

    it('never throws on a line nested as deep as a line can be (#876)', () => {
      const depth = 131_000;
      const line = `{"level":30,"time":1,"a":${'['.repeat(depth)}${']'.repeat(depth)}}`;

      expect(toServerLogRecord(line)).toMatchObject({ time: 1, truncated: true });
    });

    it.each([
      ['a line with no time', '{"level":30,"msg":"x"}'],
      ['a line whose time is not a number', '{"level":30,"time":"noon","msg":"x"}'],
      ['a line whose time is out of range', '{"level":30,"time":1e999,"msg":"x"}'],
      ['an oversized line with no time', `{"level":30,"msg":"${'x'.repeat(262_144)}"}`],
      ['an oversized line whose time is past its first 256 characters', `{"a":"${'x'.repeat(262_144)}","time":1}`],
    ])('takes the time it is read at for %s', (_, line) => {
      expect(toServerLogRecord(line).time).toBe(NOW);
    });
  });

  describe('heldForm', () => {
    it('is the line itself for a line that can be held', () => {
      const line = lineOf({ msg: 'short' });

      expect(heldForm(line)).toBe(line);
    });

    // A batch waits for its flush, so what it holds for an oversized line can
    // hold none of the line's text.
    it('holds a finished record for an oversized line, not the line (#876)', () => {
      const held = heldForm(lineOf({ msg: 'x'.repeat(2_000_000) }));

      expect(held).toEqual({ fields: {}, message: null, time: NOW - 1000, truncated: true });
      expect(JSON.stringify(held).length).toBeLessThan(200);
    });
  });
});
