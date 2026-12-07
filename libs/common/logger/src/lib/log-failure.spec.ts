import type { LoggerService } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { Logger as NestjsPinoLogger, PinoLogger } from 'nestjs-pino';
import { Writable } from 'node:stream';
import pino from 'pino';
import { describeThrown, logFailure } from './log-failure';

describe('logFailure', () => {
  const recorder = () => ({ error: jest.fn() });

  it('logs an Error as the message with its message appended, and its stack second (#1426)', () => {
    const logger = recorder();
    const boom = new Error('boom');

    logFailure(logger, 'Could not remove the attendee', boom);

    expect(logger.error.mock.calls).toEqual([['Could not remove the attendee: boom', boom.stack]]);
  });

  it('puts a thrown string into the message, with no stack argument (#1426)', () => {
    const logger = recorder();

    logFailure(logger, 'Could not remove the attendee', 'string throw');

    expect(logger.error.mock.calls).toEqual([['Could not remove the attendee: string throw']]);
  });

  // A thrown plain object shows its fields, not `[object Object]`, so the
  // line says what failed (#1426).
  it('puts undefined and a plain object, fields shown, into the message (#1426)', () => {
    const logger = recorder();

    logFailure(logger, 'Could not remove the attendee', undefined);
    logFailure(logger, 'Could not remove the attendee', { code: 'ECONNRESET', detail: { retry: false } });

    expect(logger.error.mock.calls).toEqual([
      ['Could not remove the attendee: undefined'],
      ["Could not remove the attendee: { code: 'ECONNRESET', detail: { retry: false } }"],
    ]);
  });

  it('logs an Error with no stack as its message alone (#1426)', () => {
    const logger = recorder();
    const error = new Error('no trace here');
    delete error.stack;

    logFailure(logger, 'Could not remove the attendee', error);

    expect(logger.error.mock.calls).toEqual([['Could not remove the attendee: no trace here']]);
  });

  it('renders a null-prototype object without throwing (#1426)', () => {
    const logger = recorder();

    const bare = Object.assign(Object.create(null), { code: 'ECONNRESET' });

    logFailure(logger, 'Could not remove the attendee', bare);

    expect(logger.error.mock.calls).toEqual([
      ["Could not remove the attendee: [Object: null prototype] { code: 'ECONNRESET' }"],
    ]);
  });

  it('renders an object whose toString throws without throwing (#1426)', () => {
    const logger = recorder();
    const hostile = {
      toString() {
        throw new Error('no string for you');
      },
    };

    logFailure(logger, 'Could not remove the attendee', hostile);

    expect(logger.error.mock.calls).toEqual([['Could not remove the attendee: { toString: [Function: toString] }']]);
  });

  it('logs an Error whose stack getter throws as its message alone (#1426)', () => {
    const logger = recorder();
    const error = new Error('boom');
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('no stack for you');
      },
    });

    logFailure(logger, 'Could not remove the attendee', error);

    expect(logger.error.mock.calls).toEqual([['Could not remove the attendee: boom']]);
  });

  // The path every service takes in the running app: a Nest `Logger` with a
  // context, overridden by nestjs-pino's `Logger`, writing through pino.
  // nestjs-pino hands an `Error` after the message to pino as a printf
  // argument, which pino drops; the `(message, stack)` form is the one it
  // turns into `err` (#1426).
  describe('under nestjs-pino', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    // nestjs-pino keeps one root logger per module instance, built by the
    // first `PinoLogger`, so the sink is shared and cleared between tests.
    const nestjsPinoLogger = new NestjsPinoLogger(new PinoLogger({ pinoHttp: { logger: pino({}, sink) } }), {});
    let previous: LoggerService | undefined;

    const onlyRecord = (): Record<string, unknown> => {
      expect(lines).toHaveLength(1);
      return JSON.parse(lines[0]) as Record<string, unknown>;
    };

    beforeEach(() => {
      lines.length = 0;
      previous = Logger['staticInstanceRef'];
      Logger.overrideLogger(nestjsPinoLogger);
    });

    afterEach(() => {
      Logger.overrideLogger(previous ?? false);
    });

    it("keeps the error's message and stack in the record's err, with the logger's context (#1426)", () => {
      const nestLogger = new Logger('AttendeeService');

      logFailure(nestLogger, 'Could not remove the attendee', new Error('boom'));

      const record = onlyRecord();
      const err = record['err'] as { message: string; stack: string };
      expect(err.message).toContain('boom');
      expect(err.stack).toMatch(/\n\s*at /);
      expect(record['context']).toBe('AttendeeService');
    });

    it('keeps the message in the record when the error has no stack frames (#1426)', () => {
      const nestLogger = new Logger('AttendeeService');
      const error = new Error('boom');
      error.stack = 'Error: boom';

      logFailure(nestLogger, 'Could not remove the attendee', error);

      expect(onlyRecord()['msg']).toBe('Could not remove the attendee: boom');
    });

    it("puts a thrown string into the record's msg and writes no err (#1426)", () => {
      const nestLogger = new Logger('AttendeeService');

      logFailure(nestLogger, 'Could not remove the attendee', 'string throw');

      const record = onlyRecord();
      expect(record['msg']).toBe('Could not remove the attendee: string throw');
      expect(record['err']).toBeUndefined();
    });

    it('loses the error entirely when it is passed after the message (#1426)', () => {
      const nestLogger = new Logger('AttendeeService');

      nestLogger.error('Could not remove the attendee', new Error('boom'));

      const record = onlyRecord();
      expect(record['err']).toBeUndefined();
      expect(lines[0]).not.toContain('boom');
    });
  });
});

// A sibling of logFailure's block: sites below error level call it directly.
describe('describeThrown', () => {
  it('renders an Error as its message (#1426)', () => {
    expect(describeThrown(new Error('boom'))).toBe('boom');
  });

  it('renders a thrown string as itself (#1426)', () => {
    expect(describeThrown('string throw')).toBe('string throw');
  });

  it('renders a null-prototype object with its fields, without throwing (#1426)', () => {
    expect(describeThrown(Object.assign(Object.create(null), { code: 'ECONNRESET' }))).toBe(
      "[Object: null prototype] { code: 'ECONNRESET' }",
    );
  });

  // Even `instanceof` throws on a revoked Proxy; the catch block calling
  // this must still get a string back (#1426).
  it('renders a revoked Proxy as a constant, without throwing (#1426)', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    expect(describeThrown(proxy)).toBe('[unrenderable value]');
  });

  it('renders an Error whose message getter throws as a constant, without throwing (#1426)', () => {
    const error = new Error('boom');
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('no message for you');
      },
    });

    expect(describeThrown(error)).toBe('[unrenderable value]');
  });

  it('renders a value whose custom inspect throws as a constant, without throwing (#1426)', () => {
    const hostile = {
      [Symbol.for('nodejs.util.inspect.custom')]() {
        throw new Error('no inspection for you');
      },
    };

    expect(describeThrown(hostile)).toBe('[unrenderable value]');
  });
});
