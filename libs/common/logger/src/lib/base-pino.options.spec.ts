import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { Writable } from 'node:stream';
import type { LoggerOptions, TransportTargetOptions } from 'pino';
import pino from 'pino';
import pinoHttp from 'pino-http';
import request from 'supertest';
import type { LogDestination } from './base-pino.options';
import {
  buildBasePinoOptions,
  buildLastSegmentWithholder,
  buildRequestSerializer,
  normalizeRequestPath,
  resolvePinoLevel,
} from './base-pino.options';
import { logTap } from './log-tap';

/**
 * Narrows the loose `LoggerOptions['transport']` to the multi-target
 * shape that {@link buildBasePinoOptions} always produces. Lets every
 * assertion in this file address `targets` without `any` casts.
 */
const getTargets = (transport: unknown): TransportTargetOptions[] => {
  if (transport && typeof transport === 'object' && 'targets' in transport) {
    const targets = (transport as { targets: unknown }).targets;
    if (Array.isArray(targets)) {
      return targets as TransportTargetOptions[];
    }
  }

  throw new Error('expected transport to expose targets[]');
};

// Passed explicitly so no assertion depends on whether Jest itself runs on a terminal.
const TERMINAL = { isTTY: true };

/**
 * The base options at debug, without their transport, for a logger writing to
 * a stream the spec reads: pino refuses a destination stream alongside a
 * transport.
 */
const optionsWithoutTransport = (): LoggerOptions => {
  const options = buildBasePinoOptions({ LOG_LEVEL: 'debug' });
  delete options.transport;

  return options;
};

/** Headers carrying a credential of each kind the base options redact. */
const CREDENTIAL_HEADERS = {
  Authorization: 'Bearer bearer-secret',
  Cookie: 'bge.session=cookie-secret',
  'X-API-Key': 'key-secret',
};

describe('resolvePinoLevel', () => {
  it('uses LOG_LEVEL when set', () => {
    expect(resolvePinoLevel({ LOG_LEVEL: 'trace' })).toBe('trace');
  });

  it('defaults to "info" when NODE_ENV is "production" and LOG_LEVEL is unset', () => {
    expect(resolvePinoLevel({ NODE_ENV: 'production' })).toBe('info');
  });

  it('defaults to "debug" when NODE_ENV is not "production" and LOG_LEVEL is unset', () => {
    expect(resolvePinoLevel({ NODE_ENV: 'development' })).toBe('debug');
  });

  it('defaults to "debug" when both NODE_ENV and LOG_LEVEL are unset', () => {
    expect(resolvePinoLevel({})).toBe('debug');
  });

  it('lets LOG_LEVEL override the NODE_ENV-derived default', () => {
    expect(resolvePinoLevel({ NODE_ENV: 'production', LOG_LEVEL: 'trace' })).toBe('trace');
  });
});

describe('buildBasePinoOptions', () => {
  it('always configures at least one transport target', () => {
    const options = buildBasePinoOptions({}, TERMINAL);

    expect(getTargets(options.transport)).toHaveLength(1);
  });

  it('pretty-prints with colour when stdout is a terminal', () => {
    const targets = getTargets(buildBasePinoOptions({}, { isTTY: true }).transport);

    expect(targets).toEqual([{ target: 'pino-pretty', level: 'debug', options: { colorize: true, singleLine: true } }]);
  });

  it('writes JSON lines to stdout when stdout is not a terminal (#627)', () => {
    const targets = getTargets(buildBasePinoOptions({}, { isTTY: false }).transport);

    expect(targets).toEqual([{ target: 'pino/file', level: 'debug', options: { destination: 1 } }]);
  });

  it('treats a stream without isTTY as no terminal (#627)', () => {
    // A piped process.stdout has no isTTY property at runtime, though its type declares one.
    const targets = getTargets(buildBasePinoOptions({}, {} as LogDestination).transport);

    expect(targets).toEqual([{ target: 'pino/file', level: 'debug', options: { destination: 1 } }]);
  });

  it('applies the resolved level to the top-level options', () => {
    const options = buildBasePinoOptions({ LOG_LEVEL: 'warn' }, TERMINAL);

    expect(options.level).toBe('warn');
  });

  it('applies the resolved level to every transport target', () => {
    const targets = getTargets(buildBasePinoOptions({ LOG_LEVEL: 'warn' }, TERMINAL).transport);

    for (const target of targets) {
      expect(target.level).toBe('warn');
    }
  });

  it('uses the production default level when only NODE_ENV=production is provided', () => {
    const options = buildBasePinoOptions({ NODE_ENV: 'production' });

    expect(options.level).toBe('info');
  });

  it('does NOT inject a pino-opentelemetry-transport target', () => {
    const targets = getTargets(
      buildBasePinoOptions(
        {
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
        },
        TERMINAL,
      ).transport,
    );

    expect(targets.some((t) => t.target === 'pino-opentelemetry-transport')).toBe(false);
  });

  it('does NOT install a mixin (OTel correlation is layered by @bge/otel)', () => {
    const options = buildBasePinoOptions({}, TERMINAL);

    expect(options.mixin).toBeUndefined();
  });

  it('defaults env to process.env when no argument is supplied', () => {
    const originalLogLevel = process.env['LOG_LEVEL'];
    const originalNodeEnv = process.env['NODE_ENV'];

    process.env['LOG_LEVEL'] = 'fatal';
    process.env['NODE_ENV'] = 'production';

    try {
      const options = buildBasePinoOptions();
      expect(options.level).toBe('fatal');
    } finally {
      if (originalLogLevel === undefined) {
        delete process.env['LOG_LEVEL'];
      } else {
        process.env['LOG_LEVEL'] = originalLogLevel;
      }

      if (originalNodeEnv === undefined) {
        delete process.env['NODE_ENV'];
      } else {
        process.env['NODE_ENV'] = originalNodeEnv;
      }
    }
  });
});

describe('credential redaction (#748)', () => {
  type LogRecord = Record<string, any>;

  let server: http.Server;
  let lines: string[];

  const records = (): LogRecord[] =>
    lines
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));

  const findRecord = (msg: string): LogRecord => {
    const record = records().find((r) => r['msg'] === msg);
    if (!record) {
      throw new Error(`no log record with msg "${msg}"`);
    }

    return record;
  };

  // pino-http writes the access line when the response finishes, which can
  // land just after the client has read the response.
  const waitForAccessLine = async (): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (records().some((r) => r['msg'] === 'request completed')) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    throw new Error('the access line was never logged');
  };

  beforeEach(() => {
    const options = optionsWithoutTransport();
    lines = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const httpLogger = pinoHttp({ logger: pino(options, sink) });

    server = http.createServer((req, res) => {
      httpLogger(req, res);
      req.log.info('inside the handler');
      res.setHeader('Set-Cookie', ['bge.session=cookie-secret', 'bge.other=second-secret']);
      res.end();
    });
  });

  afterEach(() => {
    server.close();
  });

  it('logs no authorization, cookie or x-api-key value on the access line, at debug', async () => {
    await request(server).get('/').set(CREDENTIAL_HEADERS);
    await waitForAccessLine();

    const { req } = findRecord('request completed');

    expect(req.headers.authorization).toBe('[Redacted]');
    expect(req.headers.cookie).toBe('[Redacted]');
    expect(req.headers['x-api-key']).toBe('[Redacted]');
    const output = lines.join('');
    expect(output).not.toContain('bearer-secret');
    expect(output).not.toContain('cookie-secret');
    expect(output).not.toContain('key-secret');
  });

  it('logs no set-cookie value, however many cookies the response sets', async () => {
    await request(server).get('/');
    await waitForAccessLine();

    const { res } = findRecord('request completed');

    expect(res.headers['set-cookie']).toBe('[Redacted]');
    expect(lines.join('')).not.toContain('second-secret');
  });

  it('redacts the request on a line the handler logs while the request is handled', async () => {
    await request(server).get('/').set(CREDENTIAL_HEADERS);
    await waitForAccessLine();

    const { req } = findRecord('inside the handler');

    expect(req.headers.authorization).toBe('[Redacted]');
  });

  it('adds no placeholder for a credential the request did not carry', async () => {
    await request(server).get('/');
    await waitForAccessLine();

    const { req } = findRecord('request completed');

    expect(req.headers).not.toHaveProperty('authorization');
    expect(req.headers).not.toHaveProperty('cookie');
    expect(req.headers).not.toHaveProperty('x-api-key');
  });
});

describe('normalizeRequestPath (#935)', () => {
  it.each([
    ['/API/Users/Me', '/api/users/me'],
    ['/api/users/', '/api/users'],
    ['/api/users///', '/api/users'],
    ['/api//users', '/api//users'],
    ['/', '/'],
    ['///', '/'],
    ['', '/'],
  ])('normalizes %j to %j', (path, expected) => {
    expect(normalizeRequestPath(path)).toBe(expected);
  });

  // A run of slashes that does not end the path is the input a trailing-slash
  // regular expression backtracks on; the scan leaves it as it is.
  it('keeps a long run of slashes that does not end the path', () => {
    const path = `/${'/'.repeat(16_384)}X`;

    expect(normalizeRequestPath(path)).toBe(path.toLowerCase());
  });
});

describe('buildRequestSerializer (#935)', () => {
  type LogRecord = { msg?: string; req: { headers: Record<string, unknown>; query?: unknown; url: string } };

  const RETURN_PATH = '/api/users/me/upstream-accounts/steam/return';
  const STEAM_ID = '76561197960287930';
  const QUERY = `openid.claimed_id=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F${STEAM_ID}&state=spent-state`;

  let server: http.Server;
  let lines: string[];

  const accessLine = async (): Promise<LogRecord> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const record = lines
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line): LogRecord => JSON.parse(line))
        .find((r) => r.msg === 'request completed');
      if (record) {
        return record;
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    throw new Error('the access line was never logged');
  };

  beforeEach(() => {
    const options = optionsWithoutTransport();
    lines = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const httpLogger = pinoHttp({
      logger: pino(options, sink),
      serializers: { req: buildRequestSerializer({ pathsWithoutQuery: [RETURN_PATH] }) },
    });

    server = http.createServer((req, res) => {
      // Express sets `query`; the bare http server stands in for it.
      Object.assign(req, { query: Object.fromEntries(new URL(req.url ?? '/', 'http://localhost').searchParams) });
      httpLogger(req, res);
      res.end();
    });
  });

  afterEach(() => {
    server.close();
  });

  it('logs only the path for a listed route, so the SteamID stays out of the logs', async () => {
    await request(server).get(`${RETURN_PATH}?${QUERY}`);

    const { req } = await accessLine();

    expect(req.url).toBe(RETURN_PATH);
    expect(req).not.toHaveProperty('query');
    expect(lines.join('')).not.toContain(STEAM_ID);
    expect(lines.join('')).not.toContain('spent-state');
  });

  it('matches the listed route however Express would, ignoring case and a trailing slash', async () => {
    await request(server).get(`${RETURN_PATH.toUpperCase()}/?${QUERY}`);

    const { req } = await accessLine();

    expect(req.url).toBe(`${RETURN_PATH.toUpperCase()}/`);
    expect(lines.join('')).not.toContain(STEAM_ID);
  });

  // An absolute-form target reaches the same route through Express, and Node
  // passes it through as `req.url`, scheme, host and query included (#935).
  it('logs only the path for a listed route requested in absolute form', async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.end(
          `GET http://api.example${RETURN_PATH}?${QUERY} HTTP/1.1\r\nHost: api.example\r\nConnection: close\r\n\r\n`,
        );
      });
      socket.on('error', reject);
      socket.on('close', () => resolve());
      socket.resume();
    });

    const { req } = await accessLine();

    expect(req.url).toBe(RETURN_PATH);
    expect(req).not.toHaveProperty('query');
    expect(lines.join('')).not.toContain(STEAM_ID);
    expect(lines.join('')).not.toContain('spent-state');
  });

  // The serializer replaces pino-http's own, so the base options' redaction
  // must still reach the request it returns (#748).
  it('still redacts the credentials on a listed route', async () => {
    await request(server).get(`${RETURN_PATH}?${QUERY}`).set(CREDENTIAL_HEADERS);

    const { req } = await accessLine();

    expect(req.headers['authorization']).toBe('[Redacted]');
    expect(req.headers['cookie']).toBe('[Redacted]');
    expect(req.headers['x-api-key']).toBe('[Redacted]');
    const output = lines.join('');
    expect(output).not.toContain('bearer-secret');
    expect(output).not.toContain('cookie-secret');
    expect(output).not.toContain('key-secret');
  });

  it('logs the full URL and query for any other route', async () => {
    await request(server).get('/api/games?search=catan');

    const { req } = await accessLine();

    expect(req.url).toBe('/api/games?search=catan');
    expect(req.query).toEqual({ search: 'catan' });
  });
});

/** A route whose last segment is withheld, and requests to it as `req.url` holds them. */
const REACTION_ROUTE = '/api/events/:eventId/chat/messages/:messageId/reactions/:emoji';
const REACTIONS = '/api/events/e1/chat/messages/m1/reactions';

describe('buildLastSegmentWithholder (#1548)', () => {
  const withhold = buildLastSegmentWithholder([REACTION_ROUTE]);
  const WITHHELD = `${REACTIONS}/[withheld]`;

  it.each([
    ['the path as sent', `${REACTIONS}/%F0%9F%91%8D`, WITHHELD],
    ['a segment not encoded at all', `${REACTIONS}/👍`, WITHHELD],
    ['a trailing slash', `${REACTIONS}/%F0%9F%91%8D/`, WITHHELD],
    ['several trailing slashes', `${REACTIONS}/%F0%9F%91%8D///`, WITHHELD],
    ['bytes that are no valid percent-encoding', `${REACTIONS}/%E0%A4%A`, WITHHELD],
    ['an encoded slash', `${REACTIONS}/%F0%9F%91%8D%2Fmore`, WITHHELD],
    ['a query string', `${REACTIONS}/%F0%9F%91%8D?again=%F0%9F%91%8D`, WITHHELD],
    ['a fragment', `${REACTIONS}/%F0%9F%91%8D#%F0%9F%91%8D`, WITHHELD],
    ['an absolute-form target', `http://api.example:3000${REACTIONS}/%F0%9F%91%8D?q=1`, WITHHELD],
    ['a backslash Express reads as a slash', `http://api.example${REACTIONS}\\%F0%9F%91%8D`, WITHHELD],
    // Express keeps a backslash in a plain path, as part of its segment.
    ['a backslash in the segment', `${REACTIONS}/x\\%F0%9F%91%8D`, WITHHELD],
    [
      'a backslash in an id',
      '/api/events/a\\b/chat/messages/m1/reactions/%F0%9F%91%8D',
      '/api/events/a\\b/chat/messages/m1/reactions/[withheld]',
    ],
    [
      'dot segments for ids, which a URL parser would resolve away',
      '/api/events/%2E%2E/chat/messages/../reactions/%F0%9F%91%8D',
      '/api/events/%2E%2E/chat/messages/../reactions/[withheld]',
    ],
    [
      'other letter case',
      '/API/Events/e1/CHAT/messages/m1/Reactions/%f0%9f%91%8d',
      '/API/Events/e1/CHAT/messages/m1/Reactions/[withheld]',
    ],
  ])('withholds the last segment of %s', (_, address, expected) => {
    expect(withhold(address)).toBe(expected);
  });

  it.each([
    ['another route', '/api/events/e1/chat/messages/m1'],
    ['the collection, with no last segment', REACTIONS],
    ['the collection with a trailing slash', `${REACTIONS}/`],
    ['a segment more', `${REACTIONS}/%F0%9F%91%8D/more`],
    ['a segment before', `/stray${REACTIONS}/%F0%9F%91%8D`],
    ['an empty id', '/api/events//chat/messages/m1/reactions/%F0%9F%91%8D'],
    // What a span's `http.route` holds names no request's data.
    ['the route as it is written', REACTION_ROUTE],
    ['a bare slash', '/'],
    ['a query that looks like the route', `/api/games?from=${REACTIONS}/x`],
    ['nothing', ''],
  ])('leaves %s alone', (_, address) => {
    expect(withhold(address)).toBeUndefined();
  });

  it('withholds nothing when no route is listed', () => {
    expect(buildLastSegmentWithholder([])(`${REACTIONS}/x`)).toBeUndefined();
  });

  // Every request's path passes through here, so a path at the request line's
  // limit must cost no more than its length.
  it('answers a long path of slashes, and of segments, at once', () => {
    const started = process.hrtime.bigint();

    for (let call = 0; call < 100; call++) {
      withhold(`${'/'.repeat(16_384)}x`);
      withhold(`/${'a/'.repeat(8_192)}`);
      withhold(`/${'a\\'.repeat(8_192)}`);
    }

    // Some 3 MB read in all; a quadratic scan of one such path alone takes 90 ms.
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1_000);
  });
});

describe('buildRequestSerializer, a withheld last segment (#1548)', () => {
  const EMOJI = '%F0%9F%A6%A9';

  let server: http.Server;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const httpLogger = pinoHttp({
      logger: pino(optionsWithoutTransport(), sink),
      serializers: {
        req: buildRequestSerializer({ pathsWithoutLastSegment: [REACTION_ROUTE], pathsWithoutQuery: [] }),
      },
    });

    server = http.createServer((req, res) => {
      // Express sets `query` and the decoded `params`; the bare http server
      // stands in for it. Both repeat what the path holds.
      Object.assign(req, { query: { again: '🦩' }, params: { path: ['reactions', '🦩'] } });
      httpLogger(req, res);
      res.end();
    });
  });

  afterEach(() => {
    server.close();
  });

  const logged = async (): Promise<string> => {
    for (let attempt = 0; attempt < 100 && !lines.join('').includes('request completed'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    return lines.join('');
  };

  it('logs a matching request with no trace of the segment, its params or its query', async () => {
    await request(server).put(`${REACTIONS}/${EMOJI}?again=${EMOJI}`);

    const output = await logged();
    const { req } = JSON.parse(output.trim()) as { req: Record<string, unknown> };

    expect(req['url']).toBe(`${REACTIONS}/[withheld]`);
    expect(req).not.toHaveProperty('params');
    expect(req).not.toHaveProperty('query');
    expect(output).not.toContain(EMOJI);
    expect(output).not.toContain('🦩');
  });

  it('logs any other request as it came, params and query included', async () => {
    await request(server).get('/api/games?search=catan');

    const { req } = JSON.parse((await logged()).trim()) as { req: Record<string, unknown> };

    expect(req['url']).toBe('/api/games?search=catan');
    expect(req['params']).toEqual({ path: ['reactions', '🦩'] });
    expect(req['query']).toEqual({ again: '🦩' });
  });
});

describe('the log tap on the base options', () => {
  // A followed log goes to a browser, so it holds no more than stdout does.
  it('taps lines after redaction (#876)', () => {
    const destination = new Writable({ write: (_chunk, _encoding, done) => done() });
    const tapped: string[] = [];
    const detach = logTap.attach((line) => tapped.push(line));

    pino(optionsWithoutTransport(), destination).info({ req: { headers: { authorization: 'secret' } } });
    detach();

    expect(tapped).toHaveLength(1);
    expect(tapped[0]).toContain('[Redacted]');
    expect(tapped[0]).not.toContain('secret');
  });
});

// The Redis driver puts the command it sent on every error it answers, and pino
// writes each of an error's own fields to stdout.
describe('a Redis error on a log line', () => {
  const args = ['session:sekret-token', '{"email":"sekret@example.com"}'];
  const replyError = () => Object.assign(new Error('OOM command not allowed'), { command: { name: 'set', args } });

  const lineFor = (err: unknown): string => {
    let line = '';
    const destination = new Writable({
      write: (chunk, _encoding, done) => {
        line += String(chunk);
        done();
      },
    });

    pino(optionsWithoutTransport(), destination).error({ err }, 'failed');

    return line;
  };

  it('names the command and leaves out its arguments (#876)', () => {
    const line = lineFor(replyError());

    expect(line).toContain('"command":{"name":"set","args":"[Redacted]"}');
    expect(line).not.toContain('sekret');
  });

  // A refused transaction carries the errors of the commands queued in it.
  it('leaves out the arguments of the errors behind a refused transaction (#876)', () => {
    const line = lineFor(Object.assign(new Error('EXECABORT'), { previousErrors: [replyError()] }));

    expect(line).toContain('"previousErrors":[{"command":{"name":"set","args":"[Redacted]"}}]');
    expect(line).not.toContain('sekret');
  });

  it.each([
    ['one of several errors', () => new AggregateError([replyError()], 'all failed')],
    ['a field of another error', () => Object.assign(new Error('gave up'), { lastNodeError: replyError() })],
  ])('leaves out the arguments of an error that is %s (#876)', (_, wrapped) => {
    const line = lineFor(wrapped());

    expect(line).toContain('"command":{"name":"set","args":"[Redacted]"}');
    expect(line).not.toContain('sekret');
  });

  // pino's serializer copies an error's own fields, and leaves what is no error as it is.
  const errorWith = (fields: object) => Object.assign(new Error('failed'), fields);
  it.each([
    ['no error', undefined, undefined],
    ['a null error', null, null],
    ['an error that is text', 'text', 'text'],
    ['an error with no command', errorWith({ code: 'X' }), { code: 'X' }],
    ['a field that is null, and one that is a list', errorWith({ a: null, b: ['x'] }), { a: null, b: ['x'] }],
    ['a command with no arguments', errorWith({ command: { name: 'ping' } }), { command: { name: 'ping' } }],
    ['no errors behind a transaction', errorWith({ previousErrors: [] }), { previousErrors: [] }],
  ])('leaves a line with %s as it is (#876)', (_, err, logged) => {
    const line = lineFor(err);
    const record = JSON.parse(line) as { err?: unknown };

    expect(line).not.toContain('[Redacted]');
    expect(record.err).toEqual(
      err instanceof Error ? { type: 'Error', message: 'failed', stack: err.stack, ...(logged as object) } : logged,
    );
  });
});
