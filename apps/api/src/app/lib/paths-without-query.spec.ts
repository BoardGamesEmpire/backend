import { CHAT_REACTION_PATH } from '@bge/event';
import { MEDIA_STREAM_ROUTE_PATH } from '@bge/media';
import { QueryWithholdingSpanProcessor } from '@bge/otel';
import { Controller, Delete, Put } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { PATHS_WITHOUT_QUERY, requestSerializer } from './paths-without-query';

/**
 * The attributes of a request's span to `target` once the list is applied. The
 * span is held to this list's own rule, not to the instrumentation's default
 * redaction, which happens to name `sig`.
 */
async function tracedAttributes(target: string): Promise<Record<string, unknown>> {
  const processor = new QueryWithholdingSpanProcessor();
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [processor, new SimpleSpanProcessor({ exporter })] });
  processor.withholdQueryFor(PATHS_WITHOUT_QUERY);

  const [path, query] = target.split('?');
  provider
    .getTracer('spec')
    .startSpan('GET', { attributes: { 'http.target': target, 'url.path': path, 'url.query': query } })
    .end();
  const [span] = exporter.getFinishedSpans();
  await provider.shutdown();

  return span.attributes;
}

describe('PATHS_WITHOUT_QUERY', () => {
  // A start the server refuses before reading the link ticket leaves it
  // unspent, so it must not reach the logs (#1049).
  it('keeps the link ticket of an app sign-in start out of the logs', () => {
    const req = requestSerializer({
      id: '1',
      method: 'GET',
      url: '/api/auth/app-sign-in/start?provider=fake&ticket=unspent-ticket&code_challenge=c',
      query: { provider: 'fake', ticket: 'unspent-ticket', code_challenge: 'c' },
      params: {},
      headers: {},
      remoteAddress: '127.0.0.1',
      remotePort: 1,
      raw: {} as never,
    });

    expect(req.url).toBe('/api/auth/app-sign-in/start');
    expect(JSON.stringify(req)).not.toContain('unspent-ticket');
  });

  // A signed media URL's signature lets anyone fetch the file until it
  // expires, so a log reader must not be able to replay it (#1973).
  describe('a signed media URL (#1973)', () => {
    const SIG = 'replayable-signature';
    const query = { slug: 'local', key: 'media/m1/cover.png', exp: '1798000000', sig: SIG };
    const target = `${MEDIA_STREAM_ROUTE_PATH}?${new URLSearchParams(query)}`;

    it('keeps the signature out of the logs', () => {
      const req = requestSerializer({
        id: '1',
        method: 'GET',
        url: target,
        query,
        params: {},
        headers: {},
        remoteAddress: '127.0.0.1',
        remotePort: 1,
        raw: {} as never,
      });

      expect(req.url).toBe('/api/media-stream');
      expect(JSON.stringify(req)).not.toContain(SIG);
    });

    it('keeps the signature out of trace spans', async () => {
      await expect(tracedAttributes(target)).resolves.toEqual({
        'http.target': MEDIA_STREAM_ROUTE_PATH,
        'url.path': MEDIA_STREAM_ROUTE_PATH,
      });
    });
  });

  // An Admin can follow the request log while the server runs, and what someone
  // searches for is theirs.
  describe.each([
    ['a game search', '/api/games/search', { query: 'sekret-text' }],
    ['a list of a game’s expansions', '/api/games/search/expansions', { externalId: 'sekret-text' }],
    ['a list of a game’s families', '/api/games/search/families', { externalId: 'sekret-text' }],
    ['a user search', '/api/users/search', { q: 'sekret-text' }],
    ["a search of an event's offered games", '/api/events/event-1/offered-games', { q: 'sekret-text' }],
    ['a search of the households', '/api/admin/households', { q: 'sekret-text' }],
    ['a product search', '/api/products/search', { query: 'sekret-text' }],
    ['a search of a game’s products', '/api/products/search/for-game', { externalId: 'sekret-text' }],
  ])('the text of %s (#876)', (_, path, query) => {
    const target = `${path}?${new URLSearchParams(query)}`;

    it('stays out of the logs', () => {
      const req = requestSerializer({
        id: '1',
        method: 'GET',
        url: target,
        query,
        params: {},
        headers: {},
        remoteAddress: '127.0.0.1',
        remotePort: 1,
        raw: {} as never,
      });

      expect(req.url).toBe(path);
      expect(JSON.stringify(req)).not.toContain('sekret-text');
    });

    it('stays out of trace spans', async () => {
      await expect(tracedAttributes(target)).resolves.toEqual({ 'http.target': path, 'url.path': path });
    });
  });
});

// A reaction's route ends in the emoji the caller chose, which no log line
// holds. Requests go through Nest's own router to a stub on the route the event
// lib names, which that lib's spec holds its controller to, so a spelling that
// reaches the route is shown to be withheld (#1548).
describe('PATHS_WITHOUT_LAST_SEGMENT', () => {
  const EMOJI = '%F0%9F%A6%A9';
  const route = CHAT_REACTION_PATH.replace(':eventId', 'event-1').replace(':messageId', 'message-1');
  const path = route.replace(':emoji', EMOJI);
  const reached = jest.fn();

  @Controller()
  class ReactionRouteStub {
    @Put(CHAT_REACTION_PATH)
    add(): void {
      reached('PUT');
    }

    @Delete(CHAT_REACTION_PATH)
    remove(): void {
      reached('DELETE');
    }
  }

  let app: NestExpressApplication;
  let lines: string[];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [ReactionRouteStub] }).compile();
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });

    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    app.use(pinoHttp({ logger: pino({ level: 'info' }, sink), serializers: { req: requestSerializer } }));
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    lines = [];
  });

  /** Sends `target` byte for byte, since `node:http` would rewrite some of these, and answers the status. */
  const sent = (method: 'DELETE' | 'PUT', target: string): Promise<number> => {
    const { port } = app.getHttpServer().address() as AddressInfo;

    return new Promise((resolve, reject) => {
      let answer = '';
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(
          `${method} ${target} HTTP/1.1\r\nHost: api.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
        ),
      );
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (answer += chunk));
      socket.on('end', () => resolve(Number(answer.split(' ')[1])));
      socket.on('error', reject);
    });
  };

  /** The request the access line holds, once it is written, and the whole output. */
  const accessLine = async (): Promise<{ output: string; req: Record<string, unknown> }> => {
    for (let attempt = 0; attempt < 100 && !lines.join('').includes('"msg":"request'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const output = lines.join('');
    const { req } = JSON.parse(output.trim()) as { req: Record<string, unknown> };

    return { output, req };
  };

  const expectWithheld = async () => {
    const { output, req } = await accessLine();

    expect(req['url']).toMatch(/\/reactions\/\[withheld\]$/i);
    expect(req).not.toHaveProperty('params');
    expect(req).not.toHaveProperty('query');
    expect(output.toUpperCase()).not.toContain(EMOJI);
    expect(output).not.toContain('🦩');
  };

  it.each([
    ['as a client sends it', path],
    ['with a trailing slash', `${path}/`],
    ['in other letter case', path.replace('/api/events/', '/API/Events/').replace('/reactions/', '/REACTIONS/')],
    ['with lowercase hex', path.toLowerCase()],
    ['with an encoded slash in the segment', `${path}%2Fmore`],
    ['with a query that repeats the segment', `${path}?again=${EMOJI}`],
    ['with a fragment', `${path}#${EMOJI}`],
    ['in absolute form', `http://api.example${path}`],
    ['in absolute form with a backslash', `http://api.example${route.replace('/:emoji', `\\${EMOJI}`)}`],
    // Express reads a backslash as a slash here too, where the path holds a fragment.
    ['with a backslash and a fragment', `${route.replace('/:emoji', `\\${EMOJI}`)}#x`],
    ['with a backslash in the segment', route.replace(':emoji', `x\\${EMOJI}`)],
    ['with a backslash in an id', path.replaceAll('event-1', 'a\\b')],
    ['with dot segments for ids', path.replaceAll('event-1', '%2E%2E').replaceAll('message-1', '..')],
  ])('withholds the emoji of a reaction sent %s', async (_, target) => {
    await expect(sent('PUT', target)).resolves.toBe(200);

    expect(reached.mock.calls).toEqual([['PUT']]);
    await expectWithheld();
  });

  it('withholds the emoji of a reaction removed', async () => {
    await expect(sent('DELETE', path)).resolves.toBe(200);

    expect(reached.mock.calls).toEqual([['DELETE']]);
    await expectWithheld();
  });

  it('withholds a segment the router cannot decode', async () => {
    await expect(sent('PUT', `${path}%E0%A4%A`)).resolves.toBe(400);

    expect(reached).not.toHaveBeenCalled();
    await expectWithheld();
  });
});
